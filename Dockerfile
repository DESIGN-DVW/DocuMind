# Stage 1 — builder: compile native modules for the TARGET platform.
#
# This stage used to be pinned with --platform=${BUILDPLATFORM:-linux/amd64} to
# keep npm ci off QEMU. That silently produced broken images: building with
# --platform linux/amd64 on an arm64 machine leaves BUILDPLATFORM as arm64, so
# better-sqlite3 was compiled for arm64 and then copied into an amd64 runtime,
# where it cannot load. Unpinned, buildx builds this stage for the target, so
# the binary always matches the runtime. Cross-building is slower (a couple of
# minutes under emulation) — correctness is worth it.
FROM node:22-bookworm-slim AS builder

WORKDIR /app

# Install build tools required for native modules (better-sqlite3 uses node-gyp)
RUN apt-get update && apt-get install -y python3 make g++ && rm -rf /var/lib/apt/lists/*

# Copy package manifests and npm config first for layer cache
COPY package*.json .npmrc* ./

# Full install to compile native modules with Linux toolchain
RUN npm ci

# Remove dev dependencies to reduce image size (~50-80MB savings).
# Anything required at runtime must be a real dependency: markdownlint used to
# survive here only as a transitive dependency of the dev-only markdownlint-cli2,
# so pruning crash-looped the daemon on "Cannot find module 'markdownlint/sync'"
# (processors/lint-processor.mjs requires it at module load, and the scheduler
# and watcher both import it). It is now declared in dependencies.
RUN npm prune --omit=dev

# Copy application code (.dockerignore prevents node_modules from host)
COPY . .

# Stage 2 — runtime: minimal image with only what the daemon needs
FROM node:22-bookworm-slim AS runtime

WORKDIR /app

# Install dumb-init (PID 1 signal forwarding), curl (for HEALTHCHECK), and git (for clone mode)
RUN apt-get update && apt-get install -y dumb-init curl git && rm -rf /var/lib/apt/lists/*

# Create non-root user
RUN groupadd -r documind && useradd -r -g documind -d /app documind

# Create data directory owned by documind (named volume will mount here)
RUN mkdir -p /app/data && chown documind:documind /app/data

# Create repos directory owned by documind (used by clone mode to store cloned repos)
RUN mkdir -p /app/repos && chown documind:documind /app/repos

# Default mount point for host repositories (docker-compose.yml bind-mounts here).
# Created so the daemon starts cleanly when nothing is mounted over it.
RUN mkdir -p /repos && chown documind:documind /repos

# Copy production node_modules from builder (Linux-compiled binaries)
COPY --from=builder /app/node_modules ./node_modules

# Copy application code with correct ownership
COPY --chown=documind:documind . .

# Safety: remove any stray DB files or secrets that slipped through .dockerignore
RUN rm -f data/documind.db data/*.db-wal data/*.db-shm .env

# Run as non-root
USER documind

# The daemon defaults to 127.0.0.1, which inside a container means nothing
# outside it can connect — a published port stays unreachable and the compose
# file could never serve traffic. config/env.mjs already says to set 0.0.0.0
# "inside a container"; this is that container. Access stays gated by
# DOCUMIND_API_TOKEN, which the daemon refuses to start without.
ENV DOCUMIND_HOST=0.0.0.0

# Without this the loader falls through to the profile's repositoryRegistryPath,
# which resolves outside the image (RootDispatcher is not shipped here), so the
# daemon exits before listening. /repos is where docker-compose.yml bind-mounts
# the host repositories; with no mount it is simply an empty tree and discovery
# finds nothing, which beats refusing to start.
ENV DOCUMIND_REPOS_DIR=/repos

EXPOSE 9000

# Healthcheck — /health endpoint returns 200 when daemon is ready
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=3 \
  CMD curl -f http://localhost:9000/health || exit 1

# dumb-init as PID 1 ensures SIGTERM propagates to node (avoids 10s Docker stop timeout).
# The entrypoint creates the schema on a fresh volume, then execs CMD.
ENTRYPOINT ["dumb-init", "--", "./docker/entrypoint.sh"]

# Run node directly — NOT npm start (npm swallows SIGTERM)
CMD ["node", "daemon/server.mjs"]
