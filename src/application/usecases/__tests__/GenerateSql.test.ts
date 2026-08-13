import { test, expect } from 'bun:test';
import { generateSql } from '../GenerateSql.ts';
import type { SqlGenerator } from '../../ports/SqlGenerator.ts';
import { unwrap } from '../../../shared/Result.ts';

const fakeGen = (sql: string): SqlGenerator => ({
  generate: async () => ({ sql, explanation: 'because reasons' }),
});

const input = {
  task: { kind: 'generate' as const, prompt: 'anything' },
  schema: { tables: [] },
  dialect: 'SQLite',
};

test('generates SQL and classifies a read', async () => {
  const r = unwrap(await generateSql(fakeGen('SELECT 1'), input));
  expect(r.sql).toBe('SELECT 1');
  expect(r.kind).toBe('read');
  expect(r.explanation).toBe('because reasons');
});

test('classifies a generated write', async () => {
  const r = unwrap(await generateSql(fakeGen('UPDATE t SET a = 1'), input));
  expect(r.kind).toBe('write');
});

test('a generator failure becomes an err Result, not a throw', async () => {
  const boom: SqlGenerator = {
    generate: async () => {
      throw new Error('no API key');
    },
  };
  const r = await generateSql(boom, input);
  expect(r.ok).toBe(false);
});

test('forwards the caller cancellation signal to the generator port', async () => {
  let received: AbortSignal | undefined;
  const generator: SqlGenerator = {
    generate: async (_input, signal?: AbortSignal) => {
      received = signal;
      return { sql: 'SELECT 1', explanation: '' };
    },
  };
  const controller = new AbortController();

  await generateSql(generator, input, { signal: controller.signal });

  expect(received).toBe(controller.signal);
});

test('a request for missing tables is served once, then the retry must answer', async () => {
  // The whole point of the follow-up is that the model stops substituting a
  // similar-looking table. Serving it must therefore (1) actually add what it
  // asked for and (2) close the door, so an unsatisfiable model still answers.
  const seen: { tables: string[]; canAsk: boolean | undefined }[] = [];
  const generator: SqlGenerator = {
    generate: async (i) => {
      seen.push({
        tables: i.schema.tables.map((t) => t.name),
        canAsk: i.canRequestTables,
      });
      return seen.length === 1
        ? { needTables: ['vendor.invoices'] }
        : { sql: 'SELECT 1 FROM vendor.invoices', explanation: '' };
    },
  };
  let asked: readonly string[] = [];

  const r = unwrap(
    await generateSql(
      generator,
      { ...input, schema: { tables: [], omitted: { tableCount: 3, schemas: ['vendor'] } } },
      {
        lookup: async (names) => {
          asked = names;
          return [{ name: 'vendor.invoices', columns: [] }];
        },
      },
    ),
  );

  expect(asked).toEqual(['vendor.invoices']);
  expect(seen[0]).toEqual({ tables: [], canAsk: true });
  expect(seen[1]).toEqual({ tables: ['vendor.invoices'], canAsk: false });
  expect(r.sql).toBe('SELECT 1 FROM vendor.invoices');
});

test('the retry keeps the declared keys the first attempt was given', async () => {
  // Rebuilding the schema for the retry must not quietly cost the model what it
  // already had: dropped here, the second attempt joins by name guessing — the
  // exact failure the keys were sent to prevent, and only on the retry path,
  // where it would be hardest to notice.
  const relations = [
    { from: 'app.shipments', columns: ['parcel_of'], to: 'app.orders', refColumns: ['id'] },
  ];
  const seen: (readonly unknown[] | undefined)[] = [];
  const generator: SqlGenerator = {
    generate: async (i) => {
      seen.push(i.schema.relations);
      return seen.length === 1
        ? { needTables: ['vendor.invoices'] }
        : { sql: 'SELECT 1', explanation: '' };
    },
  };

  await generateSql(
    generator,
    {
      ...input,
      schema: {
        tables: [{ name: 'app.orders', columns: [] }],
        relations,
        omitted: { tableCount: 3, schemas: ['vendor'] },
      },
    },
    { lookup: async () => [{ name: 'vendor.invoices', columns: [] }] },
  );

  expect(seen).toEqual([relations, relations]);
});

test('without a lookup the generator is never offered the follow-up', async () => {
  let canAsk: boolean | undefined = true;
  const generator: SqlGenerator = {
    generate: async (i) => {
      canAsk = i.canRequestTables;
      return { sql: 'SELECT 1', explanation: '' };
    },
  };
  await generateSql(generator, input);
  expect(canAsk).toBe(false);
});

test('a generator that asks again instead of answering fails loudly', async () => {
  const generator: SqlGenerator = {
    generate: async () => ({ needTables: ['whatever'] }),
  };
  const r = await generateSql(generator, input, { lookup: async () => [] });
  expect(r.ok).toBe(false);
});

test('a repair can resolve an omitted table through the same bounded follow-up', async () => {
  const seen: { canAsk: boolean | undefined; tables: string[] }[] = [];
  const generator: SqlGenerator = {
    generate: async (i) => {
      seen.push({
        canAsk: i.canRequestTables,
        tables: i.schema.tables.map((table) => table.name),
      });
      return seen.length === 1
        ? { needTables: ['orders'] }
        : { sql: 'SELECT total FROM orders', explanation: 'reads total from orders' };
    },
  };
  const r = unwrap(
    await generateSql(
      generator,
      {
        ...input,
        task: {
          kind: 'repair',
          statement: 'SELECT totl FROM orders',
          databaseError: 'no such column: totl',
        },
        schema: { tables: [], omitted: { tableCount: 1, schemas: [] } },
      },
      { lookup: async () => [{ name: 'orders', columns: [] }] },
    ),
  );
  expect(seen).toEqual([
    { canAsk: true, tables: [] },
    { canAsk: false, tables: ['orders'] },
  ]);
  expect(r.sql).toBe('SELECT total FROM orders');
  expect(r.kind).toBe('read');
});

test('a repair without a lookup cannot enter a hidden follow-up loop', async () => {
  const generator: SqlGenerator = {
    generate: async () => ({ needTables: ['whatever'] }),
  };
  const r = await generateSql(generator, {
    ...input,
    task: {
      kind: 'repair',
      statement: 'SELECT bad',
      databaseError: 'no such table',
    },
  });
  expect(r.ok).toBe(false);
});
