---
date: "2026-12-22"
status: "accepted"
deciders: ["David Viard", "Claude @ DocuMind"]
---

# ADR-002: The RAG is a Separate Product; DocuMind is One Source Adapter

## Context

DISPATCH-161 asked three repos — RootDispatcher, AgentHub and DocuMind — to take positions on building one RAG rather than two. `shared-packages` had proposed building it as an extension of DocuMind, because DocuMind already holds the keyword half: `scripts/db/query-utils.mjs` runs `documents_fts MATCH ? ORDER BY rank`, and `content` is stored for every indexed document. The Q&A package (`qa-core`, `qa-server`, `qa-shadcn`) had separately planned its own RAG on Postgres + pgvector, so built as written the ecosystem would have had two.

This ADR records the answers to the dispatch's four questions.

The first answer reverses the position DocuMind argued initially. The engineering case for an extension was real — reuse the scanner, the repo discovery, the classification rules, the watcher, the relationship graph, all of which exist and are debugged. The commercial case beats it: **clients need their own source and may not accept DocuMind.** A RAG that requires installing an internal documentation daemon cannot be sold. That is not an edge case, it is the market.

## Decision

### 1. The RAG is a separate project, independent of and agnostic to DocuMind

DocuMind is the internal base tool and becomes **one source adapter** among several. A client's own source — Confluence, a file share, whatever they run — is another. The RAG consumes sources; it does not live inside one.

**What this moves:** the first artifact to define is not the RAG schema but the **source contract** — what any source must expose (chunks, metadata, access tags, status, provenance, embedding model + version + dimension) for the RAG to consume it. The dispatch's "schema first" instinct was right but aimed one level too low. This is now a product boundary, which is the kind of thing that cannot be refactored later.

`retrieve_context` survives with a better job: it is DocuMind's **implementation of the source contract**, exposed as a tool on the existing MCP server. No new MCP server — `mcp-registry.json` already decides which repo gets which server, so access control gets its mechanism for free.

**One condition.** SQLite has no row-level security, so the access tags in the dispatch's point 4d can only be enforced in the query layer. `retrieve_context` must therefore be the *only* read path for tenant-scoped content — no raw SQL, no `/search` passthrough.

### 2. SQLite on the DocuMind side; the RAG product decides its own store

The question splits either side of the boundary, and that is the correct consequence of the separation rather than a compromise.

- **DocuMind as a source:** SQLite, unchanged. 273 MB is nothing, the data is already there, and a vector extension is one load.
- **The RAG product:** almost certainly Postgres + pgvector, because clients bring multi-tenancy, concurrent writers and hosting constraints SQLite cannot meet.

The database-agnostic layer the proposal asked for is what lets both be true at once.

**DocuMind is not migrating to Postgres for the RAG's sake.** If the RAG is independent, DocuMind's storage choice stops being the RAG's problem, and migrating would pay a cost in the wrong repo — a server dependency, connection management and a deployment story for a daemon that is one process, one user, one file on loopback. Revisit when **DocuMind's own** workload demands it: concurrent writers, multiple machines, or a corpus SQLite struggles with. None hold today.

**Ownership:** DocuMind writes the schema document, because DocuMind implements ingestion. `shared-packages` owns the chunk / citation / source **types**. Those two must land as one reviewed pair or they will drift immediately.

**Deployment note:** PM2 runs from the `DocuMind-live` worktree, where `node_modules` and `data/` are symlinks into the main checkout. A native SQLite extension must live in that shared `node_modules` and be loaded by path, with extension loading enabled explicitly on `better-sqlite3`.

### 3. Embedding model: local first, deliberately reversible

The Claude API reference carries no embeddings endpoint, so this is a third-party choice either way.

Cost is not the deciding factor: 12.5M words is roughly 17M tokens, single-digit dollars once at any current embedding price. Decide on quality and operational fit.

**Local (Ollama) first**, for two reasons that are not about retrieval quality:

- **The secrets argument cuts harder than the dispatch wrote it.** A RAG already copies repo text into a second store. A hosted embedding API makes a third copy, off-box. `SECRETS-IN-DOCS-POLICY.md` exists because a literal token once propagated into 17 repos; keeping embeddings local is consistent with the policy already enforced.
- **It makes an irreversible decision reversible.** Vectors from different models are not comparable, so changing model means re-processing everything — which costs time rather than money when it runs locally. A one-way door becomes a cheap experiment.

Move to Voyage only if local retrieval measurably fails the 30–50 real test questions. Record model, version **and dimension** on every chunk regardless; dimension is what makes a mismatch fail loudly instead of silently.

### 4. Ingest drafts with a status label; do not gate on approval

Ingest AgentHub discoveries at `status: draft`, filter at query time, and require the citation surface to show status.

The reason is empirical: nothing reviews the draft queue. The feed reports 23 items escalated at 14+ days, with `PROP-001`–`003` at 220 days. Ingesting only approved discoveries would leave the RAG with almost no discoveries, removing the one source the dispatch names AgentHub as owning.

This is also the honest answer to point 4b: `status`, `supersedes` and generated-or-not belong in chunk metadata and in the rendered answer, not in an ingestion gate. A gate silently drops content; a label lets the reader judge.

### 5. Precondition — do not embed the corpus as it stands

Measured 2026-11-15, before any embedding work:

| Measure | Value |
| - | - |
| Documents indexed | 13,513 |
| Words / content | 12.5M / 100 MB (273 MB database) |
| Live rows (absolute path, re-scanned) | 5,351 — 43% of words |
| Stale rows (single 2026-11-07 import) | 8,162 |

Embedding that produces a RAG where a year-old handover and a vendored dependency README compete with today's rule — the failure point 4b warns about, arriving as a majority of the index rather than an edge case. `documents.path` was also stored in two forms, so one file could occupy two rows and both would be chunked.

**Chunking waits on:** DISPATCH-150 (merged — nested repo discovery), the path normalisation of PR #77 (merged), a full re-scan, and a re-measurement of the corpus.

### 6. Ingestion exclusions are one shared list

Ingestion reuses the scanner's ignore list — `orchestrator.mjs` already hardcodes `node_modules`, `dist`, `build`, `.claude/worktrees` — plus `ctx.scanIgnore`, plus an explicit deny for `.env*` and secret-scan output. One list, one place. Otherwise the RAG and the scanner will disagree about what exists, and the RAG will be the one holding the key.

## Consequences

### What changes

- The Q&A package drops its own RAG plan; `qa-server` keeps FAQ storage and display and becomes a client of the RAG.
- The source contract is written before any back-end is chosen, and ships with the `shared-packages` types.
- DocuMind gains `retrieve_context` on its existing MCP server, as the only read path for tenant-scoped content.
- DocuMind keeps SQLite. No Postgres migration on its account.

### What does not change

- DocuMind stays the internal base tool, public and open source on GitHub.
- Client data never touches the DocuMind repository or its database — a separate product, a separate store, a separate process.

### Open

- Whether AgentHub and RootDispatcher go public is a separate decision with its own audit. RootDispatcher holds `memory/`, the full dispatch history, `credential-expiry.json`, port registries and decision logs; that is not a visibility flip.

## Related

- `RootDispatcher/dispatches/pending/ALL/DISPATCH-161-rag-discussion-one-rag-built-on-documind-shared-by.md`
- `DVWDesign/docs/rag/rag-reference-en.md` — the guide that described the RAG as standalone
- `RootDispatcher/docs/security/SECRETS-IN-DOCS-POLICY.md`
- [ADR-001](ADR-001-retire-kuzu.md) — the precedent for not keeping a second store DocuMind does not need
