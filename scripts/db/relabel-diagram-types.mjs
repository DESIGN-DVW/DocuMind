#!/usr/bin/env node

/**
 * Re-detect `diagrams.diagram_type` from each registered `.mmd` source
 * (DISPATCH-160, step 4).
 *
 * register_diagram used to default to 'flowchart' and only recognise a few
 * keywords, and its update path never refreshed the type at all — so a row kept
 * whatever it was first given. Both are fixed in processors/mermaid-processor.mjs
 * and daemon/mcp-server.mjs; this corrects the rows already stored.
 *
 * Some rows point at a git worktree that has since been removed (for example
 * `sp-wt-tlcore/` instead of `shared-packages/`). Those sources still exist in
 * the repository the row names, so the path is healed to the canonical repo
 * before the row is written off — otherwise a diagram is permanently stuck with
 * whatever type it was first given.
 *
 * Rows whose `.mmd` cannot be found in the canonical repo either are reported
 * and left alone: the stored type is the only record left, and guessing would
 * be worse than keeping it.
 *
 * Dry run is the default. Nothing is written without `--apply`.
 *
 * Usage:
 *   node scripts/db/relabel-diagram-types.mjs [--apply] [--json]
 *
 * @module scripts/db/relabel-diagram-types
 */

import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { DB_PATH, REPOS_DIR } from '../../config/env.mjs';
import { detectDiagramType } from '../../processors/mermaid-processor.mjs';

/**
 * Resolve a stored .mmd path that no longer exists to the same file inside the
 * canonical repository checkout, preserving the path below the repo root.
 *
 * @param {string} storedPath absolute path recorded in diagrams.mermaid_path
 * @param {string} repository repository name recorded on the row
 * @returns {string|null} healed absolute path, or null when not found
 */
function healPath(storedPath, repository) {
  if (!repository || !REPOS_DIR) return null;
  const repoRoot = path.join(REPOS_DIR, repository);
  if (!fs.existsSync(repoRoot)) return null;

  // Re-root the portion of the path at and below `docs/`, which is where
  // diagram sources live; fall back to the bare filename.
  const segments = storedPath.split(path.sep);
  const docsIdx = segments.lastIndexOf('docs');
  const candidates = [];
  if (docsIdx !== -1) candidates.push(path.join(repoRoot, ...segments.slice(docsIdx)));
  candidates.push(path.join(repoRoot, 'docs', 'diagrams', path.basename(storedPath)));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const apply = process.argv.includes('--apply');
const asJson = process.argv.includes('--json');

const db = new Database(DB_PATH);
db.pragma('busy_timeout = 5000');

const rows = db
  .prepare('SELECT id, name, repository, diagram_type, mermaid_path FROM diagrams ORDER BY id')
  .all();

const changes = [];
const missing = [];
const healed = [];
let unchanged = 0;

for (const row of rows) {
  let sourcePath = row.mermaid_path;
  let content;
  try {
    content = fs.readFileSync(sourcePath, 'utf-8');
  } catch {
    const repaired = healPath(row.mermaid_path, row.repository);
    if (!repaired) {
      missing.push(row);
      continue;
    }
    try {
      content = fs.readFileSync(repaired, 'utf-8');
    } catch {
      missing.push(row);
      continue;
    }
    healed.push({ ...row, healedPath: repaired });
    sourcePath = repaired;
  }
  // diagram_type is an open TEXT vocabulary (migration 010), so whatever the
  // source declares is recorded verbatim — no value is unstorable.
  const detected = detectDiagramType(content);
  const pathChanged = sourcePath !== row.mermaid_path;
  if (detected === row.diagram_type && !pathChanged) unchanged++;
  else changes.push({ ...row, detected, healedPath: pathChanged ? sourcePath : null });
}

const summary = {
  dry_run: !apply,
  diagrams: rows.length,
  to_relabel: changes.length,
  already_correct: unchanged,
  paths_healed: healed.length,
  source_missing: missing.length,
};

if (!asJson) {
  console.log(`${apply ? 'APPLY' : 'DRY RUN'} — re-detect diagram_type\n`);
  console.log(`  diagrams registered     ${rows.length}`);
  console.log(`  already correct         ${unchanged}`);
  console.log(`  to re-label             ${changes.length}`);
  console.log(`  stale paths healed      ${healed.length}`);
  console.log(`  .mmd missing (skipped)  ${missing.length}`);
  if (changes.length) {
    console.log('\n  re-labelling:');
    for (const c of changes) {
      console.log(`    #${c.id}  ${c.diagram_type} -> ${c.detected}`);
      console.log(`         ${c.repository} / ${c.name}`);
      if (c.healedPath) console.log(`         path -> ${c.healedPath}`);
    }
  }
  if (missing.length) {
    console.log('\n  source missing, type left as stored:');
    for (const m of missing)
      console.log(`    #${m.id}  ${m.diagram_type}  ${m.repository} / ${m.name}`);
  }
}

if (!apply) {
  if (asJson) console.log(JSON.stringify({ ...summary, changes }, null, 2));
  else console.log(`\nNothing written. Re-run with --apply.`);
  db.close();
  process.exit(0);
}

const update = db.prepare('UPDATE diagrams SET diagram_type = ? WHERE id = ?');
const updateWithPath = db.prepare(
  'UPDATE diagrams SET diagram_type = ?, mermaid_path = ? WHERE id = ?'
);
const run = db.transaction(list => {
  for (const c of list) {
    if (c.healedPath) updateWithPath.run(c.detected, c.healedPath, c.id);
    else update.run(c.detected, c.id);
  }
});
run(changes);

summary.relabelled = changes.length;
if (asJson) console.log(JSON.stringify({ ...summary, changes }, null, 2));
else {
  console.log(`\n✓ re-labelled ${changes.length} diagram(s).`);
  console.log('  Regenerate the registry snapshots so the markdown matches:');
  console.log('    curl -X POST -H "Authorization: Bearer $DOCUMIND_API_TOKEN" \\');
  console.log(
    '      -H \'Content-Type: application/json\' -d \'{"mode":"full"}\' http://localhost:9000/scan'
  );
}
db.close();
