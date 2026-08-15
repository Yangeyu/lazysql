import { test, expect } from 'bun:test';
import { complete, type Completion, type SchemaCatalog } from '../sqlCompleter.ts';
import type { ColumnDef } from '../../../domain/datasource/schema.ts';

// Completion ranks names; the catalog holds whole definitions (the NL→SQL
// context reads their types). These cases only care about the names.
const cols = (...names: string[]): ColumnDef[] =>
  names.map((name) => ({ name, dataType: 'text', nullable: true, isPrimaryKey: false }));
const values = (completion: Completion): string[] =>
  completion.candidates.map((candidate) => candidate.value);

// A schemaless catalog (SQLite-like) — keeps the unqualified-completion cases
// focused; the schema-aware cases below use their own multi-schema catalog.
const catalog: SchemaCatalog = {
  schemas: [],
  tables: ['users', 'orders'],
  tablesBySchema: {},
  columnsByTable: {
    users: cols('id', 'name', 'email'),
    orders: cols('id', 'user_id', 'amount'),
  },
  relations: [], // completion does not read them
};

test('suggests tables after FROM', () => {
  const c = complete('SELECT * FROM us', catalog);
  expect(c.word).toBe('us');
  expect(values(c)).toContain('users');
  expect(values(c)).not.toContain('amount'); // not a column context
});

test('lists all tables when FROM has no prefix yet', () => {
  const c = complete('SELECT * FROM ', catalog);
  expect(c.word).toBe('');
  expect(values(c)).toEqual(['orders', 'users']);
});

test('suggests columns after SELECT', () => {
  const c = complete('SELECT na', catalog);
  expect(values(c)).toContain('name');
});

test('scopes column suggestions to the referenced table', () => {
  const c = complete('SELECT name FROM users WHERE em', catalog);
  expect(values(c)).toContain('email'); // users column
  expect(values(c)).not.toContain('amount'); // orders not referenced
});

test('falls back to keywords at the start', () => {
  const c = complete('SEL', catalog);
  expect(values(c)).toContain('SELECT');
});

test('columns rank above keywords in a column context (no prefix)', () => {
  const c = complete('SELECT * FROM orders WHERE ', catalog);
  // first suggestion is a column of orders, not an uppercase keyword
  expect(['amount', 'id', 'user_id'].includes(values(c)[0] ?? '')).toBe(true);
});

test('a completed value or closing paren does not open a generic keyword list', () => {
  expect(values(complete('UPDATE users SET id = id + 10 WHERE id <= 2', catalog))).toEqual([]);
  expect(values(complete('CREATE TABLE copy (id INTEGER)', catalog))).toEqual([]);
  expect(values(complete('SELECT 1;', catalog))).toEqual([]);
});

test('a blank editor still offers leading statement verbs', () => {
  expect(values(complete('', catalog))).toContain('SELECT');
});

// ── DDL + the catalog-independent keyword set (the "no DROP suggestion" fix) ──

test('suggests DROP (and the DDL verbs) at the start of a statement', () => {
  const c = complete('dro', catalog);
  expect(values(c)).toContain('DROP');
});

test('keywords complete even without a catalog (before introspection)', () => {
  // null catalog → no tables/columns, but keyword completion must still work.
  expect(values(complete('dro', null))).toContain('DROP');
  expect(values(complete('SEL', null))).toContain('SELECT');
});

test('after a DDL verb, suggests object kinds plus tables', () => {
  const c = complete('DROP ', catalog);
  expect(values(c)).toContain('TABLE');
  expect(values(c)).toContain('VIEW');
});

test('after DROP TABLE, suggests table names', () => {
  const c = complete('DROP TABLE us', catalog);
  expect(values(c)).toContain('users');
});

// ── schema-aware completion (multi-schema Postgres-like catalog) ──

const pg: SchemaCatalog = {
  schemas: ['public', 'mastra'],
  tables: ['users', 'orders', 'threads'],
  tablesBySchema: {
    public: ['users', 'orders'],
    mastra: ['threads'],
  },
  columnsByTable: {
    'public.users': cols('id', 'name', 'email'),
    'public.orders': cols('id', 'amount'),
    'mastra.threads': cols('id', 'title'),
    // bare fallbacks (first schema wins)
    users: cols('id', 'name', 'email'),
    orders: cols('id', 'amount'),
    threads: cols('id', 'title'),
  },
  relations: [],
};

test('suggests schema names alongside tables after FROM', () => {
  const c = complete('SELECT * FROM pub', pg);
  expect(values(c)).toContain('public');
});

test('a schema qualifier lists that schema’s tables', () => {
  const c = complete('SELECT * FROM mastra.', pg);
  expect(c.word).toBe('');
  expect(values(c)).toEqual(['threads']);
});

test('a schema qualifier filters that schema’s tables by prefix', () => {
  const c = complete('SELECT * FROM public.or', pg);
  expect(values(c)).toEqual(['orders']);
});

test('after DROP SCHEMA, suggests schema names', () => {
  const c = complete('DROP SCHEMA ma', pg);
  expect(values(c)).toContain('mastra');
});

test('a table qualifier lists that table’s columns (qualified key de-collides)', () => {
  const c = complete('SELECT * FROM mastra.threads WHERE mastra.threads.ti', pg);
  expect(values(c)).toContain('title');
  expect(values(c)).not.toContain('email'); // not public.users
});

test('an alias qualifier resolves to its relation’s columns (FROM may follow the cursor)', () => {
  // The cursor sits after `u.na`, before the FROM clause is even typed — the
  // whole-statement relation scan still resolves the alias `u`.
  const text = 'SELECT u.na FROM public.users u';
  const caret = text.indexOf(' FROM');
  const c = complete(text, pg, caret);
  expect(c.word).toBe('na');
  expect(values(c)).toContain('name');
});

test('column scope honours a schema-qualified FROM reference', () => {
  const c = complete('SELECT  FROM mastra.threads WHERE ti', pg);
  expect(values(c)).toContain('title');
  expect(values(c)).not.toContain('amount'); // orders not referenced
});

test('candidates retain their semantic kind and include active-dialect words', () => {
  const dialectCatalog: SchemaCatalog = { ...catalog, keywords: ['PRAGMA'] };
  expect(complete('PRA', dialectCatalog).candidates).toEqual([
    { value: 'PRAGMA', kind: 'keyword' },
  ]);
  expect(complete('SELECT * FROM us', catalog).candidates[0]).toEqual({
    value: 'users',
    kind: 'table',
  });
});
