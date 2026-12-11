#!/bin/sh
# DocuMind container entrypoint.
#
# docs/DOCKER-USAGE.md has always said the container "initializes the database
# and runs a full scan" on startup. It did not: CMD went straight to the daemon,
# so a fresh volume produced /health 503 and "no such table: documents" from
# /stats until someone ran scripts/db/init-database.mjs by hand.
#
# This creates the schema when, and only when, it is missing, then hands off to
# the image's command. scripts/db/schema.sql is written with IF NOT EXISTS
# throughout, so a re-run is a no-op.
#
# It deliberately does NOT run scripts/db/migrate.mjs: schema.sql already
# contains the columns that migration adds, so running it on a fresh schema
# fails with "duplicate column name: summary".
set -e

needs_init() {
  node -e '
    const Database = require("better-sqlite3");
    const path = process.env.DOCUMIND_DB || "data/documind.db";
    try {
      const db = new Database(path, { readonly: true, fileMustExist: true });
      const row = db
        .prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type=\x27table\x27 AND name=\x27documents\x27")
        .get();
      db.close();
      process.exit(row.n ? 1 : 0);   // 1 = schema present, nothing to do
    } catch {
      process.exit(0);               // missing or unreadable -> initialise
    }
  '
}

if needs_init; then
  echo "[entrypoint] no schema found — initialising database"
  node scripts/db/init-database.mjs || {
    echo "[entrypoint] database initialisation failed" >&2
    exit 1
  }
else
  echo "[entrypoint] schema present — skipping initialisation"
fi

exec "$@"
