/**
 * Pure parseColumns tests for the dialect-declared semantic markers.
 * `jsonKind`: presence = the column's declared type is JSON; 'canonical' only
 * for types the database normalizes on write (Postgres jsonb, MySQL json) —
 * Postgres `json` and SQLite declared JSON keep their text verbatim.
 * `valueKind: 'boolean'`: each engine's boolean spelling normalizes to the one
 * marker the cell editor keys typed drafts on.
 */

import { test, expect } from 'bun:test';
import { PostgresDialect } from '../PostgresDialect.ts';
import { MySqlDialect } from '../MySqlDialect.ts';
import { SqliteDialect } from '../SqliteDialect.ts';

const OPAQUE_ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

test('Postgres marks jsonb columns canonical — json is verbatim JSON', () => {
  const raw = {
    columns: ['column_name', 'data_type', 'is_nullable', 'is_pk'],
    rows: [
      ['id', 'integer', 'NO', true],
      ['doc', 'jsonb', 'YES', false],
      ['doc_text', 'json', 'YES', false],
    ],
  };
  const cols = new PostgresDialect().parseColumns(raw);
  expect(cols.find((c) => c.name === 'doc')?.jsonKind).toBe('canonical');
  expect(cols.find((c) => c.name === 'doc_text')?.jsonKind).toBe('verbatim');
  expect(cols.find((c) => c.name === 'id')?.jsonKind).toBeUndefined();
});

test('MySQL marks json columns canonical', () => {
  const raw = {
    columns: ['column_name', 'data_type', 'is_nullable', 'column_key'],
    rows: [
      ['id', 'int', 'NO', 'PRI'],
      ['doc', 'json', 'YES', ''],
    ],
  };
  const cols = new MySqlDialect().parseColumns(raw);
  expect(cols.find((c) => c.name === 'doc')?.jsonKind).toBe('canonical');
  expect(cols.find((c) => c.name === 'id')?.jsonKind).toBeUndefined();
});

test('SQLite marks declared JSON/JSONB columns verbatim — TEXT is not JSON', () => {
  const raw = {
    columns: ['name', 'type', 'notnull', 'pk'],
    rows: [
      ['id', 'INTEGER', 1, 1],
      ['doc', 'JSON', 0, 0],
      ['doc_b', 'jsonb', 0, 0],
      ['label', 'TEXT', 0, 0],
    ],
  };
  const cols = new SqliteDialect().parseColumns(raw);
  expect(cols.find((c) => c.name === 'doc')?.jsonKind).toBe('verbatim');
  expect(cols.find((c) => c.name === 'doc_b')?.jsonKind).toBe('verbatim');
  expect(cols.find((c) => c.name === 'label')?.jsonKind).toBeUndefined();
});

test('Postgres resolves an enum column to its type name + allowed values', () => {
  const raw = {
    columns: ['column_name', 'data_type', 'udt_name', 'is_nullable', 'is_pk', 'enum_values'],
    rows: [
      ['id', 'integer', 'int4', 'NO', true, []],
      ['status', 'USER-DEFINED', 'mood', 'NO', false, ['sad', 'ok', 'happy']],
    ],
  };
  const cols = new PostgresDialect().parseColumns(raw);
  const status = cols.find((c) => c.name === 'status');
  expect(status?.dataType).toBe('mood'); // not the opaque 'USER-DEFINED'
  expect(status?.enumValues).toEqual(['sad', 'ok', 'happy']);
  expect(cols.find((c) => c.name === 'id')?.enumValues).toBeUndefined();
});

test('MySQL extracts ENUM values from column_type, honoring quotes and commas', () => {
  const raw = {
    columns: ['column_name', 'data_type', 'column_type', 'is_nullable', 'column_key'],
    rows: [
      ['id', 'int', 'int', 'NO', 'PRI'],
      ['status', 'enum', "enum('a,b','it''s')", 'NO', ''],
    ],
  };
  const cols = new MySqlDialect().parseColumns(raw);
  expect(cols.find((c) => c.name === 'status')?.enumValues).toEqual(['a,b', "it's"]);
  expect(cols.find((c) => c.name === 'id')?.enumValues).toBeUndefined();
});

test('Postgres marks boolean columns with valueKind', () => {
  const raw = {
    columns: ['column_name', 'data_type', 'is_nullable', 'is_pk'],
    rows: [
      ['id', 'integer', 'NO', true],
      ['active', 'boolean', 'YES', false],
    ],
  };
  const cols = new PostgresDialect().parseColumns(raw);
  expect(cols.find((c) => c.name === 'active')?.valueKind).toBe('boolean');
  expect(cols.find((c) => c.name === 'id')?.valueKind).toBeUndefined();
});

test('MySQL marks tinyint(1) boolean — wider tinyints are numbers', () => {
  const raw = {
    columns: ['column_name', 'data_type', 'column_type', 'is_nullable', 'column_key'],
    rows: [
      ['active', 'tinyint', 'tinyint(1)', 'YES', ''],
      ['level', 'tinyint', 'tinyint(4)', 'YES', ''],
    ],
  };
  const cols = new MySqlDialect().parseColumns(raw);
  expect(cols.find((c) => c.name === 'active')?.valueKind).toBe('boolean');
  expect(cols.find((c) => c.name === 'level')?.valueKind).toBeUndefined();
});

test('SQLite marks declared BOOLEAN/bool columns — INTEGER is a number', () => {
  const raw = {
    columns: ['name', 'type', 'notnull', 'pk'],
    rows: [
      ['active', 'BOOLEAN', 0, 0],
      ['legacy', 'bool', 0, 0],
      ['qty', 'INTEGER', 0, 0],
    ],
  };
  const cols = new SqliteDialect().parseColumns(raw);
  expect(cols.find((c) => c.name === 'active')?.valueKind).toBe('boolean');
  expect(cols.find((c) => c.name === 'legacy')?.valueKind).toBe('boolean');
  expect(cols.find((c) => c.name === 'qty')?.valueKind).toBeUndefined();
});

test('dialects declare program ID formats from primary-key field constraints', () => {
  const pg = new PostgresDialect().parseColumns({
    columns: [
      'column_name', 'data_type', 'character_maximum_length', 'is_nullable', 'is_pk',
    ],
    rows: [
      ['uuid_id', 'uuid', null, 'NO', true],
      ['text_id', 'character varying', 20, 'NO', true],
    ],
  });
  expect(pg.map((column) => column.idGeneration)).toEqual([
    { kind: 'uuid' },
    {
      kind: 'randomText',
      length: 20,
      alphabet: OPAQUE_ID_ALPHABET,
    },
  ]);

  const mysql = new MySqlDialect().parseColumns({
    columns: [
      'column_name', 'data_type', 'column_type', 'character_maximum_length',
      'is_nullable', 'column_key',
    ],
    rows: [['id', 'varchar', 'varchar(64)', 64, 'NO', 'PRI']],
  });
  expect(mysql[0]?.idGeneration).toEqual({
    kind: 'randomText',
    length: 32,
    alphabet: OPAQUE_ID_ALPHABET,
  });

  const sqlite = new SqliteDialect().parseColumns({
    columns: ['name', 'type', 'notnull', 'pk'],
    rows: [['id', 'CHAR(24)', 1, 1]],
  });
  expect(sqlite[0]?.idGeneration).toEqual({
    kind: 'randomText',
    length: 24,
    alphabet: OPAQUE_ID_ALPHABET,
  });
});

test('dialects declare what omission means instead of making the UI guess', () => {
  const pg = new PostgresDialect().parseColumns({
    columns: [
      'column_name', 'data_type', 'is_nullable', 'column_default', 'is_identity',
      'identity_generation', 'is_generated', 'generation_expression', 'is_pk',
    ],
    rows: [
      ['id', 'integer', 'NO', "nextval('items_id_seq'::regclass)", 'NO', null, 'NEVER', null, true],
      ['name', 'text', 'NO', null, 'NO', null, 'NEVER', null, false],
      ['slug', 'text', 'YES', null, 'NO', null, 'ALWAYS', 'lower(name)', false],
    ],
  });
  expect(pg.map((c) => c.insertBehavior)).toEqual([
    { kind: 'default', expression: "nextval('items_id_seq'::regclass)" },
    { kind: 'required' },
    { kind: 'generated', expression: 'lower(name)' },
  ]);

  const mysql = new MySqlDialect().parseColumns({
    columns: [
      'column_name', 'data_type', 'column_type', 'is_nullable', 'column_key',
      'column_default', 'extra', 'generation_expression',
    ],
    rows: [
      ['id', 'int', 'int', 'NO', 'PRI', null, 'auto_increment', ''],
      ['name', 'varchar', 'varchar(255)', 'NO', '', null, '', ''],
      ['slug', 'varchar', 'varchar(255)', 'YES', '', null, 'STORED GENERATED', 'lower(`name`)'],
    ],
  });
  expect(mysql.map((c) => c.insertBehavior)).toEqual([
    { kind: 'default', expression: 'AUTO_INCREMENT' },
    { kind: 'required' },
    { kind: 'generated', expression: 'lower(`name`)' },
  ]);

  const sqlite = new SqliteDialect().parseColumns({
    columns: ['name', 'type', 'notnull', 'pk', 'dflt_value', 'hidden', 'without_rowid'],
    rows: [
      ['id', 'INTEGER', 1, 1, null, 0, 0],
      ['name', 'TEXT', 1, 0, null, 0, 0],
      ['created_at', 'TEXT', 1, 0, 'CURRENT_TIMESTAMP', 0, 0],
      ['slug', 'TEXT', 0, 0, null, 2, 0],
    ],
  });
  expect(sqlite.map((c) => c.insertBehavior)).toEqual([
    { kind: 'default', expression: 'rowid' },
    { kind: 'required' },
    { kind: 'default', expression: 'CURRENT_TIMESTAMP' },
    { kind: 'generated' },
  ]);

  const withoutRowid = new SqliteDialect().parseColumns({
    columns: ['name', 'type', 'notnull', 'pk', 'dflt_value', 'hidden', 'without_rowid'],
    rows: [['id', 'INTEGER', 1, 1, null, 0, 1]],
  });
  expect(withoutRowid[0]?.insertBehavior).toEqual({ kind: 'required' });
});
