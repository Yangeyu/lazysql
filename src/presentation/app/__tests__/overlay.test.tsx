/**
 * Overlay integration: the `?` help and the cell inspector float OVER the
 * workbench (lazygit-style) instead of replacing it. Driven through the real App
 * so it exercises App's background/overlay split + the Overlay primitive's
 * absolute compositing. The regression this guards: an open overlay must NOT
 * unmount the panes — the sidebar tree stays visible beside it.
 *
 * A wide terminal keeps the centered panel off the fixed-width sidebar (cols
 * 0–27), making "is the background still there?" observable.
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

const DB = join(tmpdir(), `lazysql-overlay-${process.pid}.db`);
const noSecrets = { get: async () => null, set: async () => {}, delete: async () => {} } as any;
const profile = { id: 't', name: 'TestDB', driver: 'sqlite' as const, options: { file: DB } };
const svc: ConnectionService = {
  readPassword: async () => ok(null),
  list: async () => [profile],
  open: (p) => openConnection(p, { factory: createDataSource, secrets: noSecrets }),
  save: async () => {},
  remove: async () => {},
};

beforeAll(() => {
  const db = new Database(DB, { create: true });
  db.exec('CREATE TABLE widgets (id INTEGER PRIMARY KEY, name TEXT);');
  db.exec("INSERT INTO widgets (name) VALUES ('alpha');");
  db.close();
});
afterAll(() => rmSync(DB, { force: true }));

test('the ? help floats over the workbench — the sidebar tree stays visible', async () => {
  // Wide enough that the content-sized help panel still leaves the fixed-width
  // sidebar uncovered — the point here is compositing, not panel size.
  const h = await renderTest(<Root connectionService={svc} initial={profile} />, {
    width: 160,
    height: 30,
  });
  await h.until((f) => f.includes('CONNECTIONS')); // sidebar present

  h.press('?'); // open the help overlay
  await h.until((f) => f.includes('Keybindings'));
  const f = h.frame();
  expect(f).toContain('Keybindings'); // the overlay drew…
  expect(f).toContain('CONNECTIONS'); // …and the sidebar is STILL there behind it
  expect(f).toContain('widgets'); // …including the tree item
  h.cleanup();
});

test('F1 action search filters the live command registry above the workbench', async () => {
  const h = await renderTest(<Root connectionService={svc} initial={profile} />, {
    width: 120,
    height: 24,
  });
  await h.until((frame) => frame.includes('widgets'));

  h.press('F1');
  await h.until((frame) => frame.includes('Actions'));
  expect(h.frame()).toContain('Reload connections and re-read the object tree');
  await h.type('saved password');
  await h.until((frame) => frame.includes('Remove the selected connection'));
  expect(h.frame()).not.toContain('Switch connection');

  h.esc();
  await h.until((frame) => !frame.includes('Actions'));
  expect(h.frame()).toContain('CONNECTIONS');
  h.cleanup();
});

test('typing in F1 action search does not leak into the focused SQL editor', async () => {
  const h = await renderTest(<Root connectionService={svc} initial={profile} />, {
    width: 120,
    height: 24,
  });
  await h.until((frame) => frame.includes('widgets'));

  h.press(':');
  await h.until((frame) => frame.includes('⏎ accept/run'));
  await h.type('SEL');
  h.press('F1');
  await h.until((frame) => frame.includes('Actions'));
  await h.type('candidate');
  h.esc();
  await h.until((frame) => !frame.includes('Actions'));

  expect(h.frame()).toContain('SEL');
  expect(h.frame()).not.toContain('SELcandidate');
  h.cleanup();
});

test('the ? help widens to fit long descriptions and scrolls on overflow', async () => {
  const h = await renderTest(<Root connectionService={svc} initial={profile} />, {
    width: 120,
    height: 20, // shorter than the sidebar context's binding list
  });
  await h.until((f) => f.includes('CONNECTIONS'));

  h.press('?');
  await h.until((f) => f.includes('Keybindings'));
  const f = h.frame();
  // The longest binding description survives whole — the old fixed 58-col
  // panel clipped it mid-word.
  expect(f).toContain('(schema/category), else this one');
  expect(f).toContain('j/k scroll'); // taller than the panel → scroll affordance

  h.press('j'); // scroll one line
  await h.until((g) => g.includes('(2–'));
  h.press('k'); // and back up
  await h.until((g) => g.includes('(1–'));
  h.cleanup();
});

test('on a narrow terminal the ? help wraps long descriptions instead of clipping', async () => {
  const h = await renderTest(<Root connectionService={svc} initial={profile} />, {
    width: 70, // narrower than the fixed panel width → descriptions must wrap
    height: 34,
  });
  await h.until((f) => f.includes('CONNECTIONS'));

  h.press('?');
  await h.until((f) => f.includes('Keybindings'));
  // The tail of the longest description survives on a continuation row —
  // clipping would have cut it at the panel edge.
  expect(h.frame()).toContain('else this one');
  h.cleanup();
});

test('the workbench and action overlay stay bounded on a narrow terminal', async () => {
  const h = await renderTest(<Root connectionService={svc} initial={profile} />, {
    width: 40,
    height: 12,
  });
  await h.until((frame) => frame.includes('TestDB'));
  expect(h.frame().split('\n').every((line) => line.length <= 40)).toBe(true);
  h.press('F1');
  await h.until((frame) => frame.includes('Actions'));
  expect(h.frame().split('\n').every((line) => line.length <= 40)).toBe(true);
  h.cleanup();
});

test('the cell inspector floats over the grid — the table stays visible', async () => {
  const h = await renderTest(<Root connectionService={svc} initial={profile} />, {
    width: 120,
    height: 30,
  });
  await h.until((f) => f.includes('widgets'));
  h.enter(); // open the table into the grid
  await h.until((f) => f.includes('alpha'));
  h.enter(); // ⏎ on the focused cell → inspector
  await h.until((f) => f.includes('cell')); // the inspector badge drew…
  expect(h.frame()).toContain('CONNECTIONS'); // …and the sidebar is still behind it
  h.cleanup();
});
