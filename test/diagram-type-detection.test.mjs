// Tests for Mermaid diagram-type detection (DISPATCH-160).
// Run: node --test test/diagram-type-detection.test.mjs
//
// register_diagram used to start from 'flowchart' and search the whole file for
// a handful of keywords, so erDiagram became 'flowchart' (seen on
// shared-packages/docs/diagrams/timeline-core-model.mmd), the modern `flowchart`
// keyword never reached the folder_tree branch (which only matched `graph`), and
// every other Mermaid type silently became a flowchart too. The folder_tree
// heuristic also fired on any `/` in the source, so a URL turned an ordinary
// flowchart into a folder tree.

import test from 'node:test';
import assert from 'node:assert/strict';
import { detectDiagramType } from '../processors/mermaid-processor.mjs';

test('erDiagram — the reported case', () => {
  assert.equal(detectDiagramType('erDiagram\n  USER ||--o{ ORDER : places\n'), 'er');
});

test('named types map to their DocuMind names', () => {
  assert.equal(detectDiagramType('sequenceDiagram\n  A->>B: hi\n'), 'sequence');
  assert.equal(detectDiagramType('stateDiagram-v2\n  [*] --> Idle\n'), 'state');
  assert.equal(detectDiagramType('stateDiagram\n  [*] --> Idle\n'), 'state');
  assert.equal(detectDiagramType('classDiagram\n  Foo <|-- Bar\n'), 'relationship_graph');
  assert.equal(detectDiagramType('gantt\n  title A\n'), 'gantt');
});

test('graph and flowchart are treated alike', () => {
  assert.equal(detectDiagramType('graph TD\n  A[One] --> B[Two]\n'), 'flowchart');
  assert.equal(detectDiagramType('flowchart LR\n  A[One] --> B[Two]\n'), 'flowchart');
});

test('unknown types keep their Mermaid keyword instead of becoming flowchart', () => {
  for (const kw of ['mindmap', 'journey', 'timeline', 'pie', 'quadrantChart', 'gitGraph']) {
    assert.equal(detectDiagramType(`${kw}\n  whatever\n`), kw);
  }
});

test('frontmatter, comments and %%{init}%% directives are skipped', () => {
  const src = [
    '---',
    'title: Core model',
    '---',
    '%% a comment mentioning sequenceDiagram',
    '%%{init: {"theme":"dark"}}%%',
    '',
    'erDiagram',
    '  A ||--o{ B : has',
  ].join('\n');
  assert.equal(detectDiagramType(src), 'er');
});

test('a keyword inside a node label does not decide the type', () => {
  // `gantt` and `sequenceDiagram` appear only as text, not as the opening keyword.
  const src = 'flowchart TD\n  A["we dropped the gantt"] --> B["see sequenceDiagram docs"]\n';
  assert.equal(detectDiagramType(src), 'flowchart');
});

// folder_tree is no longer guessed from the source. The old rule fired on any
// '/', so URLs became folder trees; narrowing it to folder vocabulary still
// mislabelled a flowchart whose node read "Extract IDML + Links/ folder", while
// the one folder_tree row in the database contains no folder vocabulary at all.
// Path shape and prose cannot distinguish the two, so a caller that knows the
// diagram is a folder tree passes the type to generateDiagram instead.
test('a path-shaped or folder-worded label does not become a folder tree', () => {
  assert.equal(
    detectDiagramType('graph TD\n  R["src/lib/util"] --> N["node_modules"]\n'),
    'flowchart'
  );
  assert.equal(
    detectDiagramType('flowchart TD\n  Z["IDML ZIP"] --> E["Extract Links/ folder"]\n'),
    'flowchart'
  );
  assert.equal(
    detectDiagramType('flowchart LR\n  A["https://example.com/docs"] --> B["a/b"]\n'),
    'flowchart'
  );
});

test('empty or junk source yields unknown rather than guessing', () => {
  assert.equal(detectDiagramType(''), 'unknown');
  assert.equal(detectDiagramType('\n\n%% only a comment\n'), 'unknown');
  assert.equal(detectDiagramType(null), 'unknown');
});

// The schema must keep diagram_type an open vocabulary. It previously carried a
// CHECK listing 7 values that omitted 'er', so a correctly detected erDiagram
// could not be stored at all (SQLITE_CONSTRAINT_CHECK). Mermaid owns this
// vocabulary and keeps adding to it, so re-closing the enum would reintroduce
// the same failure for the next new diagram type.
test('diagrams.diagram_type is stored without a closed CHECK constraint', async () => {
  const { readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const schemaPath = fileURLToPath(new URL('../scripts/db/schema.sql', import.meta.url));
  const schema = await readFile(schemaPath, 'utf-8');

  const diagramsTable = schema.match(/CREATE TABLE IF NOT EXISTS diagrams \(([\s\S]*?)\n\);/);
  assert.ok(diagramsTable, 'diagrams table definition not found in schema.sql');

  const typeColumn = diagramsTable[1].split('\n').find(line => /^\s*diagram_type\s/.test(line));
  assert.ok(typeColumn, 'diagram_type column not found');
  assert.match(typeColumn, /diagram_type TEXT NOT NULL/);
  assert.doesNotMatch(
    typeColumn,
    /CHECK/i,
    'diagram_type must not carry a CHECK constraint — see migration 010'
  );
});
