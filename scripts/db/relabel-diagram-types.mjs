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
 * Rows whose `.mmd` is no longer on disk are reported and left alone: the stored
 * type is the only record left, and guessing would be worse than keeping it.
 *
 * Dry run is the default. Nothing is written without `--apply`.
 *
 * Usage:
 *   node scripts/db/relabel-diagram-types.mjs [--apply] [--json]
 *
 * @module scripts/db/relabel-diagram-types
 */

import fs from 'fs';
import Database from 'better-sqlite3';
import { DB_PATH } from '../../config/env.mjs';
import { detectDiagramType } from '../../processors/mermaid-processor.mjs';

const apply = process.argv.includes('--apply');
const asJson = process.argv.includes('--json');

const db = new Database(DB_PATH);
db.pragma('busy_timeout = 5000');

const rows = db
  .prepare('SELECT id, name, repository, diagram_type, mermaid_path FROM diagrams ORDER BY id')
  .all();

const ALLOWED = new Set([
  'folder_tree',
  'relationship_graph',
  'decision_tree',
  'flowchart',
  'sequence',
  'state',
  'gantt',
]);

const blocked = [];
const changes = [];
const missing = [];
let unchanged = 0;

for (const row of rows) {
  let content;
  try {
    content = fs.readFileSync(row.mermaid_path, 'utf-8');
  } catch {
    missing.push(row);
    continue;
  }
  const raw = detectDiagramType(content);
  // diagrams.diagram_type has a closed CHECK constraint; a type it does not list
  // (notably 'er') is reported as blocked rather than attempted, because the
  // UPDATE would abort the whole transaction with SQLITE_CONSTRAINT_CHECK.
  const detected = ALLOWED.has(raw) ? raw : null;
  if (detected === null) {
    blocked.push({ ...row, detected: raw });
    continue;
  }
  if (detected === row.diagram_type) unchanged++;
  else changes.push({ ...row, detected });
}

const summary = {
  dry_run: !apply,
  diagrams: rows.length,
  to_relabel: changes.length,
  already_correct: unchanged,
  source_missing: missing.length,
  blocked_by_check_constraint: blocked.length,
};

if (!asJson) {
  console.log(`${apply ? 'APPLY' : 'DRY RUN'} — re-detect diagram_type\n`);
  console.log(`  diagrams registered     ${rows.length}`);
  console.log(`  already correct         ${unchanged}`);
  console.log(`  to re-label             ${changes.length}`);
  console.log(`  .mmd missing (skipped)  ${missing.length}`);
  console.log(`  blocked by CHECK        ${blocked.length}`);
  if (blocked.length) {
    console.log('\n  detected correctly, but diagrams.diagram_type forbids the value —');
    console.log('  widen the CHECK constraint to record these:');
    for (const b of blocked) {
      console.log(`    #${b.id}  ${b.diagram_type} -> ${b.detected}`);
      console.log(`         ${b.repository} / ${b.name}`);
    }
  }
  if (changes.length) {
    console.log('\n  re-labelling:');
    for (const c of changes) {
      console.log(`    #${c.id}  ${c.diagram_type} -> ${c.detected}`);
      console.log(`         ${c.repository} / ${c.name}`);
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
const run = db.transaction(list => {
  for (const c of list) update.run(c.detected, c.id);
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
