/**
 * The SQL editor as a live window onto the current result's statement:
 *   • after running a query the editor echoes that query (its placeholder), so
 *     the SQL on screen always matches the grid;
 *   • `a` re-browses the selected table as a clean SELECT *;
 *   • Tab toggles only tree ↔ results (never lands in the editor);
 *   • auto-generated browse statements never enter the ^P/^N history.
 * Driven end-to-end through the real Root over a SQLite source.
 */

import { test, beforeAll, afterAll, expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { renderTest } from '../../testing/renderTest.ts';
import { Root } from '../Root.tsx';
import { createAppStore } from '../store.ts';
import { createDataSource } from '../../../adapters/datasource/registry.ts';
import { buildUserPrompt } from '../../../adapters/llm/prompt.ts';
import { openConnection } from '../../../application/usecases/OpenConnection.ts';
import { ok } from '../../../shared/Result.ts';
import type { ConnectionService } from '../../../application/ports/ConnectionService.ts';

const DB = join(tmpdir(), `lazysql-stmt-${process.pid}.db`);
const noSecrets = { get: async () => null, set: async () => {}, delete: async () => {} } as any;
const profile = { id: 't', name: 'StmtDB', driver: 'sqlite' as const, options: { file: DB } };
const svc: ConnectionService = {
  readPassword: async () => ok(null),
  list: async () => [profile],
  open: (p) => openConnection(p, { factory: createDataSource, secrets: noSecrets }),
  save: async () => {},
  remove: async () => {},
};

beforeAll(() => {
  const db = new Database(DB, { create: true });
  db.exec('CREATE TABLE widgets (id INTEGER, name TEXT);');
  db.exec('CREATE VIEW labels AS SELECT name AS nickname FROM widgets;');
  db.exec("INSERT INTO widgets VALUES (1,'alpha'),(2,'beta');");
  db.close();
});
afterAll(() => rmSync(DB, { force: true }));

const mount = () => renderTest(<Root connectionService={svc} initial={profile} />, { width: 120, height: 30 });
const status = (f: string) => f.trimEnd().split('\n').at(-1) ?? '';

test('WHERE queries the open table repeatedly and recalls the full SQL', async () => {
  const h = await mount();
  try {
    await h.until((f) => f.includes('widgets'));
    h.enter();
    await h.until((f) => f.includes('alpha'));
    h.press(':');
    await h.until((f) => f.includes('⏎ accept/run'));
    await h.type('where id = 2');
    h.enter();
    await h.until((f) => f.includes('SELECT * FROM "widgets" where id = 2'));
    expect(h.frame()).toContain('beta');
    expect(h.frame()).not.toContain('alpha');

    h.press(':');
    await h.until((f) => f.includes('⏎ accept/run'));
    await h.type('WHERE n');
    await h.flush();
    expect(h.frame()).not.toContain('nickname');
    h.enter();
    await h.until((f) => f.includes('WHERE name'));
    await h.type(" = 'alpha'");
    h.enter();
    const sql = `SELECT * FROM "widgets" WHERE name = 'alpha'`;
    await h.until((f) => f.includes(sql));
    expect(h.frame()).not.toContain('beta');

    h.press('a');
    await h.until((f) => f.includes('beta'));
    h.press(':');
    await h.until((f) => f.includes('⏎ accept/run'));
    h.ctrl('p');
    await h.until((f) => f.includes(sql));
  } finally {
    h.cleanup();
  }
});

test('WHERE keeps the draft and asks to open a table when only the sidebar has a selection', async () => {
  const h = await mount();
  try {
    await h.until((f) => f.includes('widgets'));
    h.press(':');
    await h.until((f) => f.includes('⏎ accept/run'));
    await h.type('WHERE id = 1');
    h.enter();
    await h.until((f) => f.includes('open a table or view'));
    expect(h.frame()).toContain('WHERE id = 1');
    expect(h.frame()).not.toContain('alpha');
  } finally {
    h.cleanup();
  }
});

test('Ask AI uses the WHERE result until a new draft takes precedence', async () => {
  const prompts: string[] = [];
  const store = createAppStore({
    connectionService: svc,
    initial: profile,
    generator: {
      generate: async (input) => {
        prompts.push(buildUserPrompt(input));
        return { sql: 'SELECT 1', explanation: '' };
      },
    },
  });
  const state = store.getState;
  await state().init();
  try {
    await state().treeToggle();
    state().setQuery('WHERE id = 2');
    await state().executeQuery();
    await state().generateFromNl('sort by name');
    expect(prompts[0]).toContain('SELECT * FROM "widgets" WHERE id = 2');
    expect(prompts[0]).toContain('currently viewing table: widgets');
    expect(prompts[0]).not.toContain('beta');

    state().setQuery('WHERE id = 1');
    await state().generateFromNl('return just the name');
    expect(prompts[1]).toContain('WHERE id = 1');
    expect(prompts[1]).toContain('currently viewing table: widgets');
    expect(prompts[1]).not.toContain('WHERE id = 2');
    expect(state().result?.rows).toEqual([[2, 'beta']]);
  } finally {
    state().disconnect();
  }
});

test('after a run the editor echoes the executed query; `a` returns to a clean browse', async () => {
  const h = await mount();
  await h.until((f) => f.includes('widgets'));
  h.enter(); // browse the table
  await h.until((f) => f.includes('alpha'));
  expect(h.frame()).toContain('SELECT * FROM "widgets" LIMIT 100 OFFSET 0'); // browse echo

  h.press(':');
  await h.until((f) => f.includes('⏎ accept/run'));
  await h.type('SELECT 42 AS answer');
  h.enter();
  // The result shows, and the editor now echoes the query that produced it.
  await h.until((f) => f.includes('answer') && f.includes('42'));
  expect(h.frame()).toContain('SELECT 42 AS answer');

  h.press('a'); // focus is on the grid after a run → browse the selected table
  await h.until((f) => f.includes('SELECT * FROM "widgets" LIMIT 100 OFFSET 0'));
  expect(h.frame()).toContain('alpha'); // back to the table's rows
  h.cleanup();
});

test('Tab toggles tree ↔ results only, never the editor', async () => {
  const h = await mount();
  await h.until((f) => status(f).includes('v mark')); // starts on the tree (curated footer)
  h.tab();
  await h.until((f) => status(f).includes('inspect')); // → results grid
  h.tab();
  await h.until((f) => status(f).includes('v mark')); // → back to tree
  expect(status(h.frame())).not.toContain('tab complete'); // editor never in the cycle
  h.cleanup();
});

test('a browse statement never enters the editor history', async () => {
  const h = await mount();
  await h.until((f) => f.includes('widgets'));
  h.press(':');
  await h.until((f) => f.includes('⏎ accept/run'));
  await h.type('SELECT 7 AS lucky');
  h.enter();
  await h.until((f) => f.includes('lucky') && f.includes('7'));

  h.press('a'); // browse the table (generates SELECT * — must NOT be recorded)
  await h.until((f) => f.includes('alpha'));

  h.press(':');
  await h.until((f) => f.includes('⏎ accept/run'));
  h.ctrl('p'); // history: the most recent entry must be the typed query, not the browse
  await h.until((f) => f.includes('SELECT 7 AS lucky'));
  expect(h.frame()).not.toContain('SELECT * FROM "widgets" LIMIT');
  h.cleanup();
});
