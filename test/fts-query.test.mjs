// Tests for the shared FTS5 query sanitiser.
// Run: node --test test/fts-query.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { toFtsQuery, toFtsPhrase } from '../daemon/fts-query.mjs';

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE VIRTUAL TABLE documents_fts USING fts5(path, filename, category, content)`);
  const ins = db.prepare('INSERT INTO documents_fts VALUES (?, ?, ?, ?)');
  ins.run('a.md', 'a.md', 'guide', 'Use the mj-class attribute on mj-section');
  ins.run('b.md', 'b.md', 'guide', 'foo-bar and baz appear here');
  ins.run('c.md', 'c.md', 'guide', 'say "hello" to the world');
  ins.run('d.md', 'd.md', 'guide', 'plain words only: alpha beta');
  return db;
}

function search(db, input) {
  const q = toFtsQuery(input);
  if (!q) return [];
  return db
    .prepare('SELECT path FROM documents_fts WHERE documents_fts MATCH ? ORDER BY path')
    .all(q)
    .map(r => r.path);
}

test('raw hyphenated query reproduces the bug', () => {
  const db = makeDb();
  assert.throws(
    () => db.prepare('SELECT * FROM documents_fts WHERE documents_fts MATCH ?').all('mj-class'),
    /no such column/
  );
});

test('mj-class matches a doc containing mj-class', () => {
  assert.deepEqual(search(makeDb(), 'mj-class'), ['a.md']);
});

test('foo-bar baz matches (implicit AND)', () => {
  assert.deepEqual(search(makeDb(), 'foo-bar baz'), ['b.md']);
});

test('ordinary multi-word query unchanged', () => {
  assert.deepEqual(search(makeDb(), 'alpha beta'), ['d.md']);
});

test('user-quoted phrase stays a phrase', () => {
  assert.deepEqual(search(makeDb(), '"alpha beta"'), ['d.md']);
  assert.deepEqual(search(makeDb(), '"beta alpha"'), []);
});

test('infix OR is preserved', () => {
  assert.deepEqual(search(makeDb(), 'alpha OR hello'), ['c.md', 'd.md']);
});

test('implicit AND still applies when AND is typed', () => {
  assert.deepEqual(search(makeDb(), 'alpha AND beta'), ['d.md']);
});

test('hostile inputs never throw', () => {
  const db = makeDb();
  for (const input of [
    'say "hello',
    'a"b',
    '"',
    '""',
    'NOT',
    'NOT alpha',
    'alpha NOT beta',
    'OR',
    'alpha OR',
    'OR alpha',
    'AND',
    'path:foo',
    'foo:',
    ':',
    '*',
    'alpha*',
    '(',
    ')',
    '(alpha',
    'alpha)',
    '^alpha',
    '-alpha',
    'NEAR(a b)',
    '{path}: x',
    "it's",
    'a\\b',
    '\u0000',
  ]) {
    assert.doesNotThrow(() => search(db, input), `input: ${JSON.stringify(input)}`);
  }
});

test('blank and non-string input returns null / empty without throwing', () => {
  for (const input of ['', '   ', '\n\t', undefined, null, 42]) {
    assert.equal(toFtsQuery(input), null);
  }
  assert.deepEqual(search(makeDb(), ''), []);
});

test('embedded quote is escaped', () => {
  assert.equal(toFtsPhrase('a"b'), '"a""b"');
  assert.equal(toFtsQuery('say"x y'), '"say""x" "y"');
});

test('operator-looking tokens become literals', () => {
  assert.equal(toFtsQuery('NOT alpha'), '"NOT" "alpha"');
  assert.equal(toFtsQuery('alpha OR'), '"alpha" "OR"');
  assert.equal(toFtsQuery('a:b *'), '"a:b" "*"');
});
