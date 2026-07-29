import { test, expect } from 'bun:test';
import { cellDraftValue, formatCellValue, prettyJson } from '../cellFormat.ts';

test('pretty-prints JSON object text across multiple lines', () => {
  const { type, lines } = formatCellValue('{"a":1,"b":[2,3]}');
  expect(type).toBe('json');
  expect(lines.length).toBeGreaterThan(1);
  expect(lines[0]).toBe('{');
  expect(lines.join('\n')).toContain('"a": 1');
});

test('treats invalid JSON-looking text as plain text', () => {
  const { type, lines } = formatCellValue('{not json');
  expect(type).toContain('text');
  expect(lines).toEqual(['{not json']);
});

test('splits multi-line text into lines', () => {
  expect(formatCellValue('a\nb\nc').lines).toEqual(['a', 'b', 'c']);
});

test('null and scalars are labelled by type', () => {
  expect(formatCellValue(null).type).toBe('null');
  expect(formatCellValue(42).type).toBe('number');
  expect(formatCellValue(42).lines).toEqual(['42']);
  expect(formatCellValue(true).lines).toEqual(['true']);
});

// ── prettyJson: whitespace-only layout, tokens verbatim ──

test('prettyJson lays out nested JSON structurally, empty containers compact', () => {
  expect(prettyJson('{"a":1,"b":{"c":[1,2],"d":{}}}')).toBe(
    '{\n  "a": 1,\n  "b": {\n    "c": [\n      1,\n      2\n    ],\n    "d": {}\n  }\n}',
  );
});

test('prettyJson copies tokens verbatim — big numbers and escapes survive', () => {
  // JSON.parse→stringify would truncate the digits and resolve the escape;
  // the lexer-level layout must not.
  const pretty = prettyJson('{"n":12345678901234567890,"s":"\\u00e9 a{b:c,d}"}');
  expect(pretty).toContain('12345678901234567890');
  expect(pretty).toContain('"\\u00e9 a{b:c,d}"');
});

test('prettyJson is idempotent', () => {
  const once = prettyJson('[{"a":1},{"b":2}]');
  expect(once).not.toBeNull();
  expect(prettyJson(once ?? '')).toBe(once);
});

test('prettyJson returns null for non-JSON and bare scalars', () => {
  expect(prettyJson('{not json')).toBeNull();
  expect(prettyJson('hello')).toBeNull();
  expect(prettyJson('123')).toBeNull();
});

test('the json view keeps big numbers verbatim too', () => {
  const { type, lines } = formatCellValue('{"n":12345678901234567890}');
  expect(type).toBe('json');
  expect(lines.join('')).toContain('12345678901234567890');
});

// ── cellDraftValue: a saved draft rebinds to the cell's own type ──

test('a boolean cell draft round-trips as a real boolean, tolerantly parsed', () => {
  expect(cellDraftValue('true', false)).toBe(true);
  expect(cellDraftValue('false', true)).toBe(false);
  expect(cellDraftValue(' TRUE ', false)).toBe(true);
});

test('an unrecognised boolean draft passes through for the database to judge', () => {
  expect(cellDraftValue('yes', true)).toBe('yes');
});

test('non-boolean cells keep their draft text — the word "true" can be data', () => {
  expect(cellDraftValue('true', 'some text')).toBe('true');
  expect(cellDraftValue('1', 0)).toBe('1');
  expect(cellDraftValue('true', null)).toBe('true');
});

test('a declared boolean column converts even a NULL cell — nothing to infer from', () => {
  expect(cellDraftValue('true', null, true)).toBe(true);
  expect(cellDraftValue('false', null, true)).toBe(false);
});

test('a declared boolean outranks a legacy value; undeclared, the value decides', () => {
  // SQLite: a column declared BOOLEAN can hold pre-existing text — the
  // declaration still wins. Without a declaration (self-describing source)
  // the edited value's own type carries the conversion.
  expect(cellDraftValue('true', 'legacy-text', true)).toBe(true);
  expect(cellDraftValue('true', true)).toBe(true);
});
