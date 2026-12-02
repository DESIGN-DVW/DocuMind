// Safe FTS5 query construction for user-supplied search text.
//
// Raw user input passed to `... MATCH ?` is parsed as FTS5 query syntax, so a
// hyphenated term like `mj-class` is read as `mj` NOT-column `class` and fails
// with "no such column: class". Characters such as `:`, `(`, `*`, `^`, `-` and a
// stray `"` are all syntax. These helpers quote user text so it is always a
// literal.

/** Quote one string as an FTS5 phrase, escaping embedded double quotes. */
export function toFtsPhrase(text) {
  // NUL truncates the SQL string and surfaces as "unterminated string".
  // eslint-disable-next-line no-control-regex
  return `"${String(text)
    .replace(/\u0000/g, '')
    .replace(/"/g, '""')}"`;
}

/**
 * Turn free text into a safe FTS5 MATCH expression.
 *
 * Rules:
 * - Whitespace-separated terms are each quoted and joined by a space
 *   (implicit AND, matching the previous behaviour for ordinary queries).
 * - A user-quoted phrase ("foo bar") stays a single phrase.
 * - A bare uppercase `OR` between two terms is kept as the OR operator.
 *   Uppercase `AND` between terms is dropped (it is already implicit).
 *   Any other operator-looking token (NOT, NEAR, leading/trailing OR, `*`,
 *   `col:`, parentheses, `-x`) is treated as a literal term, never syntax.
 * - NUL bytes are stripped. No prefix matching is added (the previous code did not have it either).
 *
 * @param {unknown} input
 * @returns {string|null} MATCH expression, or null when there is nothing to
 *   search for (callers should return an empty result set).
 */
export function toFtsQuery(input) {
  if (typeof input !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  input = input.replace(/\u0000/g, ' ');

  // Tokenise: "quoted phrase" (with "" escapes) or run of non-space characters.
  const tokens = [];
  const re = /"((?:[^"]|"")*)"|(\S+)/g;
  let m;
  while ((m = re.exec(input)) !== null) {
    if (m[1] !== undefined) {
      const phrase = m[1].replace(/""/g, '"').trim();
      if (phrase) tokens.push({ kind: 'term', text: phrase });
    } else {
      tokens.push({ kind: 'bare', text: m[2] });
    }
  }

  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    const isOperand = x => x !== undefined && !(x.kind === 'bare' && /^(OR|AND)$/.test(x.text));

    if (t.kind === 'bare' && t.text === 'OR' && isOperand(prev) && isOperand(next)) {
      out.push('OR');
    } else if (t.kind === 'bare' && t.text === 'AND' && isOperand(prev) && isOperand(next)) {
      // implicit AND
    } else {
      out.push(toFtsPhrase(t.text));
    }
  }

  return out.length > 0 ? out.join(' ') : null;
}
