import { test, expect } from 'bun:test';
import { generateSql } from '../GenerateSql.ts';
import type { SqlGenerator } from '../../ports/SqlGenerator.ts';
import { unwrap } from '../../../shared/Result.ts';

const fakeGen = (sql: string): SqlGenerator => ({
  generate: async () => ({ sql, explanation: 'because reasons' }),
});

const input = { nl: 'anything', schema: { tables: [] }, dialect: 'SQLite' };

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

test('a fix input turns the table follow-up off even when a lookup is offered', async () => {
  // A repair has the failing statement in hand — asking for more tables cannot
  // serve it, and a generator that asks anyway would stall the repair.
  const seen: { canAsk: boolean | undefined; fix?: { sql: string; error: string } }[] = [];
  const generator: SqlGenerator = {
    generate: async (i) => {
      seen.push({ canAsk: i.canRequestTables, fix: i.fix });
      return { sql: 'SELECT total FROM orders', explanation: 'reads total from orders' };
    },
  };
  const r = unwrap(
    await generateSql(
      generator,
      { ...input, fix: { sql: 'SELECT totl FROM orders', error: 'no such column: totl' } },
      { lookup: async () => [] },
    ),
  );
  expect(seen).toHaveLength(1); // one attempt: no retry loop
  expect(seen[0]).toEqual({
    canAsk: false,
    fix: { sql: 'SELECT totl FROM orders', error: 'no such column: totl' },
  });
  expect(r.sql).toBe('SELECT total FROM orders');
  expect(r.kind).toBe('read');
});

test('a repair whose generator asks for tables anyway fails loudly', async () => {
  const generator: SqlGenerator = {
    generate: async () => ({ needTables: ['whatever'] }),
  };
  const r = await generateSql(generator, {
    ...input,
    fix: { sql: 'SELECT bad', error: 'no such table' },
  });
  expect(r.ok).toBe(false);
});
