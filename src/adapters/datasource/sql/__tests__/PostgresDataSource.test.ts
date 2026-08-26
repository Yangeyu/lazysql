/**
 * Postgres adapter tests: probes for a real server (auto-skips when absent),
 * seeds, runs the shared SQL contract (sqlContract.ts — the SAME assertions
 * SQLite and MySQL run), then the PG-specific extras: the full catalog of
 * object kinds (sequence/function/trigger), verbatim definitions, cascade-safe
 * reserved-word DROP, jsonb-vs-json canonicality, and uuid-column filtering.
 *
 * Bring a server up with:
 *   docker compose -f docker-compose.test.yml up -d --wait postgres
 */

import { test, expect, beforeAll, afterAll } from 'bun:test';
import { createDataSource } from '../../registry.ts';
import { runSqlContract } from './sqlContract.ts';
import type { ConnectionProfile } from '../../../../domain/connection/ConnectionProfile.ts';
import type { DataSource } from '../../../../domain/datasource/DataSource.ts';
import {
  asIntrospectable,
  asQueryable,
  asDdlScriptable,
  asRowEditable,
  asWriteErrorExplainable,
} from '../../../../domain/datasource/DataSource.ts';
import { QueryError } from '../../../../domain/errors/errors.ts';
import { listObjects } from '../../../../application/usecases/ListObjects.ts';
import { browseTable } from '../../../../application/usecases/BrowseTable.ts';
import { unwrap } from '../../../../shared/Result.ts';
import { firstPage, sql } from '../../../../domain/query/Query.ts';
import type { ObjectRef } from '../../../../domain/datasource/schema.ts';
import { columnsOf } from '../../../../domain/datasource/schema.ts';

const PG_URL =
  process.env.LAZYSQL_PG_URL ??
  'postgres://lazysql:lazysql@localhost:55432/lazysql';

const profile: ConnectionProfile = {
  id: 'pg-test',
  name: 'pg-test',
  driver: 'postgres',
  options: { connectionString: PG_URL },
};

const widget: ObjectRef = { namespace: 'public', name: 'widget', kind: 'table' };

const probe = async (): Promise<boolean> => {
  const created = await createDataSource(profile);
  if (!created.ok) return false;
  const connected = await created.value.connect();
  await created.value.disconnect();
  return connected.ok;
};

const available = await probe();
const pgTest = test.skipIf(!available);
if (!available) {
  console.warn(`⚠ Postgres not reachable at ${PG_URL} — skipping PG suite`);
}

let source: DataSource;

beforeAll(async () => {
  if (!available) return;
  source = unwrap(await createDataSource(profile));
  unwrap(await source.connect());

  // Seed via the adapter's own Queryable path (also exercises execute()).
  const queryable = asQueryable(source)!;
  const exec = (text: string) => queryable.execute(sql(text));
  await exec('DROP TABLE IF EXISTS widget_link'); // children first: they reference widget
  await exec('DROP TABLE IF EXISTS widget_pair');
  await exec('DROP TABLE IF EXISTS widget_note');
  await exec('DROP TABLE IF EXISTS widget CASCADE'); // also drops its view/index/trigger
  await exec('DROP SEQUENCE IF EXISTS counter');
  await exec('DROP FUNCTION IF EXISTS inc(integer)');
  await exec('DROP FUNCTION IF EXISTS trg()');
  await exec(
    'CREATE TABLE widget (id serial PRIMARY KEY, label text, qty integer, flag boolean)',
  );
  await exec(
    "INSERT INTO widget (label, qty) SELECT 'w' || g, g FROM generate_series(1, 25) g",
  );
  // Declares the foreign keys the relation contract reads; all stay empty.
  await exec(
    'CREATE TABLE widget_note (id int PRIMARY KEY, widget_id int REFERENCES widget(id))',
  );
  await exec('CREATE TABLE widget_pair (a int, b int, PRIMARY KEY (a, b))');
  await exec(
    `CREATE TABLE widget_link (
       id int PRIMARY KEY, first_id int, second_id int, pa int, pb int,
       FOREIGN KEY (first_id) REFERENCES widget(id),
       FOREIGN KEY (second_id) REFERENCES widget(id),
       FOREIGN KEY (pa, pb) REFERENCES widget_pair(a, b))`,
  );
  // The non-table kinds the catalog introspection + definition path must surface.
  await exec('CREATE VIEW pricey AS SELECT id, label FROM widget WHERE qty > 10');
  await exec('CREATE INDEX widget_label ON widget(label)');
  await exec('CREATE SEQUENCE counter START 5');
  await exec("CREATE FUNCTION inc(a integer) RETURNS integer LANGUAGE sql AS 'SELECT a + 1'");
  await exec(
    "CREATE FUNCTION trg() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'",
  );
  await exec(
    'CREATE TRIGGER widget_guard BEFORE UPDATE ON widget FOR EACH ROW EXECUTE FUNCTION trg()',
  );
});

afterAll(async () => {
  if (available) await source?.disconnect();
});

runSqlContract({
  available,
  source: () => source,
  widget,
  ph: (i) => `$${i}`,
});

// ── PG-specific ─────────────────────────────────────────────────────────────

pgTest('an AbortSignal cancels an in-flight server query and leaves the source usable', async () => {
  const q = asQueryable(source)!;
  const controller = new AbortController();
  const started = performance.now();
  const pending = q.execute(sql('SELECT pg_sleep(10)'), controller.signal);
  await Bun.sleep(50);
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(performance.now() - started).toBeLessThan(3_000);
  expect((await q.execute(sql('SELECT 1'))).rows[0]?.[0]).toBe(1);
});

pgTest('listObjects surfaces every object kind by kind', async () => {
  const objects = unwrap(await listObjects(source));
  const kindOf = (name: string) => objects.find((o) => o.name === name)?.kind;
  expect(kindOf('pricey')).toBe('view');
  expect(kindOf('widget_label')).toBe('index');
  expect(kindOf('counter')).toBe('sequence');
  expect(kindOf('widget_guard')).toBe('trigger');
  expect(kindOf('inc')).toBe('procedure');
});

const sourceText = async (ref: ObjectRef): Promise<string> => {
  const schema = await asIntrospectable(source)!.describe(ref);
  const s = schema.detail.find((d) => d.kind === 'source');
  return s?.kind === 'source' ? s.text : '';
};

pgTest('describe yields each source-only kind its verbatim definition', async () => {
  expect(await sourceText({ namespace: 'public', name: 'widget_label', kind: 'index' })).toMatch(/CREATE.*INDEX/i);
  expect(await sourceText({ namespace: 'public', name: 'widget_guard', kind: 'trigger' })).toMatch(/CREATE.*TRIGGER/i);
  expect(await sourceText({ namespace: 'public', name: 'inc', kind: 'procedure' })).toMatch(/CREATE.*FUNCTION/i);
  expect(await sourceText({ namespace: 'public', name: 'counter', kind: 'sequence' })).toMatch(/CREATE SEQUENCE/i);
});

pgTest('dropStatement quotes a reserved-word table so it drops for real', async () => {
  const q = asQueryable(source)!;
  await q.execute(sql('CREATE TABLE "window" (id int)'));
  const stmt = asDdlScriptable(source)!.dropStatement({
    namespace: 'public',
    name: 'window',
    kind: 'table',
  });
  expect(stmt).toBe('DROP TABLE "public"."window";');
  await q.execute(sql(stmt!));
  const objects = unwrap(await listObjects(source));
  expect(objects.find((o) => o.name === 'window')).toBeUndefined();
});

pgTest('describe marks jsonb columns canonical — json is verbatim JSON', async () => {
  const exec = (text: string) => asQueryable(source)!.execute(sql(text));
  await exec('DROP TABLE IF EXISTS jsonshapes');
  await exec('CREATE TABLE jsonshapes (id int PRIMARY KEY, doc jsonb, doc_text json)');
  try {
    const cols = columnsOf(
      await asIntrospectable(source)!.describe({ namespace: 'public', name: 'jsonshapes', kind: 'table' }),
    );
    expect(cols.find((c) => c.name === 'doc')?.jsonKind).toBe('canonical');
    expect(cols.find((c) => c.name === 'doc_text')?.jsonKind).toBe('verbatim');
    expect(cols.find((c) => c.name === 'id')?.jsonKind).toBeUndefined();
  } finally {
    await exec('DROP TABLE jsonshapes');
  }
});

pgTest('ad-hoc query columns carry jsonKind from the wire types', async () => {
  const rs = await asQueryable(source)!.execute(
    sql(`SELECT 1 AS id, '{"a":1}'::jsonb AS doc, '[1,2]'::json AS arr, '{"x":9}'::text AS txt`),
  );
  const kind = (name: string) => rs.columns.find((c) => c.name === name)?.jsonKind;
  expect(kind('doc')).toBe('canonical');
  expect(kind('arr')).toBe('verbatim'); // top-level arrays too — OIDs, not value shapes
  expect(kind('id')).toBeUndefined();
  expect(kind('txt')).toBeUndefined(); // text that looks like JSON stays untyped
});

pgTest('temporal results preserve wall-clock text and mark only timestamptz as an instant', async () => {
  const rs = await asQueryable(source)!.execute(
    sql(`SELECT
      TIMESTAMPTZ '2026-08-27 02:30:00+00' AS occurred_at,
      TIMESTAMP '2026-08-27 02:30:00' AS scheduled_at,
      DATE '2026-08-27' AS birthday`),
  );
  expect(rs.columns.map((column) => [column.dataType, column.temporalKind])).toEqual([
    ['timestamp with time zone', 'instant'],
    ['timestamp without time zone', 'localDateTime'],
    ['date', 'date'],
  ]);
  expect(rs.rows[0]?.[0]).toBe('2026-08-27T02:30:00.000Z');
  expect(rs.rows[0]?.[1]).toBe('2026-08-27 02:30:00');
  expect(rs.rows[0]?.[2]).toBe('2026-08-27');
});

pgTest('a still-referenced delete throws a coded QueryError the dialect classifies', async () => {
  // End-to-end through the real driver: the FK error must keep its SQLSTATE +
  // detail across the transactional write path (tx.execute wraps like execute),
  // and the dialect must parse the live wire format, not just fixtures.
  const q = asQueryable(source)!;
  await q.execute(sql('INSERT INTO widget_note VALUES (1, 5)'));
  try {
    let thrown: unknown;
    try {
      await asRowEditable(source)!.delete(widget, [{ column: 'id', value: 5 }]);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(QueryError);
    expect((thrown as QueryError).code).toBe('23503');
    expect(
      asWriteErrorExplainable(source)!.explainWriteError(thrown as QueryError),
    ).toEqual({ kind: 'stillReferenced', table: 'widget_note', key: '(id)=(5)' });
    // The refused delete rolled back: the parent row is still there.
    const kept = await q.execute(sql(`SELECT count(*) FROM widget WHERE id = $1`, [5]));
    expect(Number(kept.rows[0]?.[0])).toBe(1);
  } finally {
    // The seeded child table stays; only the row this test added goes away.
    await q.execute(sql('DELETE FROM widget_note'));
  }
});

pgTest('contains filter works on a uuid column (cast to text)', async () => {
  const q = asQueryable(source)!;
  await q.execute(sql('DROP TABLE IF EXISTS gadget'));
  await q.execute(sql('CREATE TABLE gadget (id uuid PRIMARY KEY, name text)'));
  await q.execute(
    sql(
      `INSERT INTO gadget VALUES
         ('6c52b8a9-124f-3dc8-ae10-de8844bbd61e', 'target'),
         ('00000000-0000-0000-0000-000000000000', 'other')`,
    ),
  );
  const result = unwrap(
    await browseTable(
      source,
      { namespace: 'public', name: 'gadget', kind: 'table' },
      {
        page: firstPage(10),
        filter: { conditions: [{ column: 'id', op: 'contains', value: '6c52b8a9' }] },
      },
    ),
  );
  expect(result.total).toBe(1);
  expect(result.rows.rows[0]?.[1]).toBe('target');
  await q.execute(sql('DROP TABLE gadget'));
});
