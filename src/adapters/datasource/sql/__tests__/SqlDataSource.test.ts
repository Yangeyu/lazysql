/**
 * SQLite adapter tests: seeds a throwaway file db, runs the shared SQL
 * contract (sqlContract.ts — the SAME assertions PG and MySQL run), then the
 * SQLite-specific extras: sqlite_master introspection of index/trigger kinds,
 * source-only describe, reserved-word DROP quoting, and driver error surfacing.
 */

import { test, expect, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';

import { createDataSource } from '../../registry.ts';
import { normalizeCell } from '../SqlDataSource.ts';
import { runSqlContract } from './sqlContract.ts';
import type { ConnectionProfile } from '../../../../domain/connection/ConnectionProfile.ts';
import type { DataSource } from '../../../../domain/datasource/DataSource.ts';
import {
  asQueryable,
  asIntrospectable,
  asDdlScriptable,
  asEditPreviewable,
} from '../../../../domain/datasource/DataSource.ts';
import { columnsOf } from '../../../../domain/datasource/schema.ts';
import { listObjects } from '../../../../application/usecases/ListObjects.ts';
import { unwrap } from '../../../../shared/Result.ts';
import { sql } from '../../../../domain/query/Query.ts';

// A JSON/JSONB column surfaces from pg/mysql as a JS object/array. normalizeCell
// must render it as faithful JSON, never the useless "[object Object]".
test('normalizeCell renders structured values as JSON, not [object Object]', () => {
  expect(normalizeCell([{ a: 1 }, { b: 2 }])).toBe('[{"a":1},{"b":2}]');
  expect(normalizeCell({ x: 'y' })).toBe('{"x":"y"}');
  expect(normalizeCell(new Date('2020-01-02T03:04:05.000Z'))).toBe(
    '2020-01-02T03:04:05.000Z',
  );
  // scalars pass through untouched
  expect(normalizeCell('hi')).toBe('hi');
  expect(normalizeCell(42)).toBe(42);
  expect(normalizeCell(null)).toBe(null);
});

const DB = join(tmpdir(), `lazysql-test-${process.pid}.db`);
let source: DataSource;

beforeAll(async () => {
  const db = new Database(DB, { create: true });
  // NOT NULL is explicit: SQLite's pragma reports notnull=0 for a bare INTEGER
  // PRIMARY KEY (legacy quirk), and the shared contract asserts pk ⇒ not null.
  db.exec(
    `CREATE TABLE widget (id INTEGER PRIMARY KEY NOT NULL, label TEXT, qty INTEGER, flag BOOLEAN);`,
  );
  // Declares the foreign keys the relation contract reads; all stay empty.
  db.exec(
    `CREATE TABLE widget_note (id INTEGER PRIMARY KEY NOT NULL, widget_id INTEGER REFERENCES widget(id));`,
  );
  db.exec(`CREATE TABLE widget_pair (a INTEGER, b INTEGER, PRIMARY KEY (a, b));`);
  db.exec(
    `CREATE TABLE widget_link (
       id INTEGER PRIMARY KEY NOT NULL,
       first_id INTEGER, second_id INTEGER, pa INTEGER, pb INTEGER,
       FOREIGN KEY (first_id) REFERENCES widget(id),
       FOREIGN KEY (second_id) REFERENCES widget(id),
       FOREIGN KEY (pa, pb) REFERENCES widget_pair(a, b));`,
  );
  // A view, a user index and a trigger — the non-table kinds the schema tier and
  // the definition path must surface (part of the adapter contract).
  db.exec(`CREATE VIEW pricey AS SELECT id, label FROM widget WHERE qty > 10;`);
  db.exec(`CREATE INDEX widget_label ON widget(label);`);
  db.exec(
    `CREATE TRIGGER widget_guard BEFORE DELETE ON widget BEGIN SELECT 1; END;`,
  );
  const ins = db.prepare('INSERT INTO widget (label, qty) VALUES (?, ?)');
  for (let i = 1; i <= 25; i++) ins.run(`w${i}`, i);
  db.close();

  const profile: ConnectionProfile = {
    id: 'test',
    name: 'test',
    driver: 'sqlite',
    options: { file: DB },
  };
  source = unwrap(await createDataSource(profile));
  unwrap(await source.connect());
});

afterAll(async () => {
  await source?.disconnect();
  rmSync(DB, { force: true });
});

runSqlContract({
  available: true,
  source: () => source,
  widget: { name: 'widget', kind: 'table' },
  ph: () => '?',
});

// ── SQLite-specific ─────────────────────────────────────────────────────────

test('listObjects surfaces views, user indexes and triggers by kind', async () => {
  const objects = unwrap(await listObjects(source));
  const kindOf = (name: string) => objects.find((o) => o.name === name)?.kind;
  expect(kindOf('pricey')).toBe('view');
  expect(kindOf('widget_label')).toBe('index');
  expect(kindOf('widget_guard')).toBe('trigger');
  expect(kindOf('widget')).toBe('table');
});

test('describe gives a source-only object just its definition section', async () => {
  const schema = await asIntrospectable(source)!.describe({
    name: 'widget_label',
    kind: 'index',
  });
  expect(schema.detail.map((d) => d.kind)).toEqual(['source']);
  const source0 = schema.detail[0];
  expect(source0?.kind === 'source' && source0.text).toMatch(/CREATE INDEX/i);
  expect(columnsOf(schema)).toEqual([]); // no rows to browse
});

test('dropStatement quotes the identifier (reserved-word safe)', () => {
  const ddl = asDdlScriptable(source)!;
  expect(ddl.dropStatement({ name: 'order', kind: 'table' })).toBe('DROP TABLE "order";');
  expect(ddl.dropStatement({ name: 'pricey', kind: 'view' })).toBe('DROP VIEW "pricey";');
});

test('edit previews echo the dialect statement with values quoted', () => {
  const preview = asEditPreviewable(source)!;
  const ref = { name: 'widget', kind: 'table' as const };
  // The quote-escaping is the point: the old hand-built preview rendered a
  // value containing a quote as broken SQL.
  expect(
    preview.previewInsert(ref, [{ column: 'label', value: "it's" }]),
  ).toBe(`INSERT INTO "widget" ("label") VALUES ('it''s')`);
  expect(preview.previewInsert(ref, [])).toBe('INSERT INTO "widget" DEFAULT VALUES');
  expect(
    preview.previewUpdate(ref, [{ column: 'id', value: 7 }], [{ column: 'label', value: "it's" }]),
  ).toBe(`UPDATE "widget" SET "label" = 'it''s' WHERE "id" = 7`);
  expect(preview.previewDelete(ref, [{ column: 'id', value: 7 }])).toBe(
    `DELETE FROM "widget" WHERE "id" = 7`,
  );
});

test('ad-hoc query columns carry jsonKind from declared column types', async () => {
  const q = asQueryable(source)!;
  await q.execute(sql(`CREATE TABLE jsondecl (id INTEGER PRIMARY KEY, meta JSON)`));
  try {
    await q.execute(sql(`INSERT INTO jsondecl VALUES (1, '{"a":1}')`));
    const rs = await q.execute(
      sql(`SELECT id, meta, json_extract(meta, '$.a') AS a FROM jsondecl`),
    );
    const kind = (name: string) => rs.columns.find((c) => c.name === name)?.jsonKind;
    expect(kind('meta')).toBe('verbatim'); // declared type survives pass-through
    expect(kind('id')).toBeUndefined();
    expect(kind('a')).toBeUndefined(); // computed expression has no declared type
  } finally {
    await q.execute(sql('DROP TABLE jsondecl'));
  }
});

test('declared SQLite temporal columns keep their text and portable semantics', async () => {
  const q = asQueryable(source)!;
  await q.execute(sql(
    'CREATE TABLE temporal_probe (created_at TIMESTAMPTZ, scheduled_at DATETIME, birthday DATE)',
  ));
  try {
    await q.execute(sql(
      "INSERT INTO temporal_probe VALUES ('2026-08-27T02:30:00.000Z', '2026-08-27 02:30:00', '2026-08-27')",
    ));
    const rs = await q.execute(sql('SELECT created_at, scheduled_at, birthday FROM temporal_probe'));
    expect(rs.columns.map((column) => [column.dataType, column.temporalKind])).toEqual([
      ['TIMESTAMPTZ', 'instant'],
      ['DATETIME', 'localDateTime'],
      ['DATE', 'date'],
    ]);
    expect(rs.rows[0]).toEqual([
      '2026-08-27T02:30:00.000Z',
      '2026-08-27 02:30:00',
      '2026-08-27',
    ]);
  } finally {
    await q.execute(sql('DROP TABLE temporal_probe'));
  }
});

test('a failed query surfaces the driver reason, not the echoed SQL', async () => {
  // The failure must carry the DB's own message (SQLite: `no such table: …`,
  // spaced) — the pre-fix message only restated the SQL (`…no_such_table`).
  const run = asQueryable(source)!.execute(sql('SELECT * FROM no_such_table'));
  await expect(run).rejects.toThrow(/no such table/i);
});
