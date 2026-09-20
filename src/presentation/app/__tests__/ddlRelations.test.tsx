/**
 * The DDL tab shows a table's declared foreign keys — both as a marker on the
 * referencing column and as a constraint in the synthesized CREATE. Driven
 * end-to-end through the real Root over a SQLite source, so the whole chain runs:
 * RelationIntrospectable → store.loadStructure → StructureView.
 *
 * A structure view that lists columns but silently omits the keys is not a
 * faithful rendering of the structure (adr/0006 §3), and the omission is exactly
 * what a user opening DDL is looking for.
 */

import { test, beforeAll, afterAll, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { renderTest } from '../../testing/renderTest.ts';
import { Root } from '../Root.tsx';
import { createDataSource } from '../../../adapters/datasource/registry.ts';
import { openConnection } from '../../../application/usecases/OpenConnection.ts';
import { ok } from '../../../shared/Result.ts';
import type { ConnectionService } from '../../../application/ports/ConnectionService.ts';

const DB = join(tmpdir(), `lazysql-ddlrel-${process.pid}.db`);
const noSecrets = { get: async () => null, set: async () => {}, delete: async () => {} } as any;
const profile = { id: 'r', name: 'RelDB', driver: 'sqlite' as const, options: { file: DB } };
const svc: ConnectionService = {
  readPassword: async () => ok(null),
  list: async () => [profile],
  open: (p) => openConnection(p, { factory: createDataSource, secrets: noSecrets }),
  save: async () => {},
  remove: async () => {},
};

beforeAll(() => {
  const db = new Database(DB, { create: true });
  // `note` sorts before `widget`, so the tree cursor starts on the child table.
  db.exec('CREATE TABLE widget (id INTEGER PRIMARY KEY, label TEXT);');
  db.exec(
    'CREATE TABLE note (id INTEGER PRIMARY KEY, widget_id INTEGER REFERENCES widget(id));',
  );
  db.close();
});
afterAll(() => rmSync(DB, { force: true }));

test('the DDL tab shows a declared foreign key on the column and in the CREATE', async () => {
  const h = await renderTest(<Root connectionService={svc} initial={profile} />, {
    width: 120,
    height: 30,
  });
  await h.until((f) => f.includes('note'));
  h.enter(); // open `note`
  await h.until((f) => f.includes('Data'));
  h.press('D'); // Data → DDL
  await h.until((f) => f.includes('CREATE TABLE'));

  const frame = h.frame();
  expect(frame).toContain('→ widget.id'); // the column says where it points
  expect(frame).toContain('FOREIGN KEY'); // the synthesized CREATE carries it
  h.cleanup();
});
