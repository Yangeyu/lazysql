import { test, expect } from 'bun:test';
import { cleanGeneratedSql } from '../sqlText.ts';

// The three shapes an NL→SQL eval against a real provider actually produced.

test('drops an explanation the model appended to the statement', () => {
  const raw =
    "SELECT name FROM public.projects WHERE status = 'not_started'; ASSUMPTION: I assumed that the status column uses 'not_started'.";
  expect(cleanGeneratedSql(raw)).toBe(
    "SELECT name FROM public.projects WHERE status = 'not_started';",
  );
});

test('unwraps a fenced block, including prose that precedes it', () => {
  const raw = '**Assumption:** web pages live in web_evidence_details.\n```sql\nSELECT count(*) FROM t\n```';
  expect(cleanGeneratedSql(raw)).toBe('SELECT count(*) FROM t');
});

test('a bare fenced block loses only the fence', () => {
  expect(cleanGeneratedSql('```sql\nSELECT 1\n```')).toBe('SELECT 1');
});

test('legitimate multi-statement output survives', () => {
  const raw = 'CREATE TABLE a (id INT); CREATE TABLE b (id INT REFERENCES a(id));';
  expect(cleanGeneratedSql(raw)).toBe(raw);
});

test('a semicolon inside a literal is not a statement boundary', () => {
  const raw = "SELECT * FROM t WHERE note = 'a; and then b'";
  expect(cleanGeneratedSql(raw)).toBe(raw);
});

test('a doubled quote inside a literal keeps the string open correctly', () => {
  const raw = "SELECT * FROM t WHERE note = 'it''s; fine' ORDER BY id";
  expect(cleanGeneratedSql(raw)).toBe(raw);
});

test('a semicolon inside a line comment is not a boundary', () => {
  const raw = 'SELECT 1 -- pick one; not two\nFROM t';
  expect(cleanGeneratedSql(raw)).toBe(raw);
});

test('plain SQL with no terminator is returned untouched', () => {
  expect(cleanGeneratedSql('  SELECT 1 FROM t  ')).toBe('SELECT 1 FROM t');
});

test('trailing prose after a legitimate multi-statement run is still dropped', () => {
  const raw = 'BEGIN; DELETE FROM t WHERE id = 1; COMMIT; Note: this removes one row.';
  expect(cleanGeneratedSql(raw)).toBe('BEGIN; DELETE FROM t WHERE id = 1; COMMIT;');
});
