import { expect, test } from 'bun:test';
import { Root } from '../Root.tsx';
import { createAppStore } from '../store.ts';
import { renderTest } from '../../testing/renderTest.ts';
import type { ConnectionService } from '../../../application/ports/ConnectionService.ts';
import { ConnectionError } from '../../../domain/errors/errors.ts';
import { err, ok } from '../../../shared/Result.ts';

test('copy waits for an available password or a manual replacement', async () => {
  const copied: string[] = [];
  const store = createAppStore({
    connectionService: {
      list: async () => [{ id: 'db', name: 'db', driver: 'mysql', options: { user: 'me' } }],
      readPassword: async () => err(new ConnectionError('unavailable')),
      open: async () => err(new ConnectionError('not used')),
      save: async () => {},
      remove: async () => {},
    },
  });
  const s = store.getState();
  await s.init();
  const opening = s.beginEditConnection();
  s.connFormCopyUrl((url) => copied.push(url));
  await opening;
  s.connFormCopyUrl((url) => copied.push(url));
  expect(copied).toEqual([]);
  s.connFormSetField('password', 'new');
  s.connFormCopyUrl((url) => copied.push(url));
  expect(copied).toEqual(['mysql://me:new@localhost:3306']);
});

test('Copy URL includes a masked password and picks up unsaved edits without closing the form', async () => {
  const copied: string[] = [];
  const service: ConnectionService = {
    list: async () => [{
      id: 'pg', name: 'Saved PG', driver: 'postgres',
      options: { host: 'db.internal', user: 'a@b', database: 'app data' },
      ssh: { host: 'bastion', keyFile: '/home/test/key' },
    }],
    readPassword: async () => ok('s@fe%20/#'),
    open: async () => err(new ConnectionError('not used')),
    save: async () => { throw new Error('unexpected save'); },
    remove: async () => {},
  };
  const h = await renderTest(
    <Root connectionService={service} clipboard={{ write: (url) => copied.push(url) }} />,
  );
  try {
    await h.until((frame) => frame.includes('Saved PG'));
    h.press('e');
    await h.until((frame) => frame.includes('••••'));
    h.ctrl('y');
    const url = 'postgres://a%40b:s%40fe%2520%2F%23@db.internal:5432/app%20data';
    await h.until((frame) => frame.includes('URL copied'));
    expect(copied).toEqual([url]);
    expect(h.frame()).not.toContain('s@fe');
    expect(h.frame()).not.toContain('s%40fe');

    const lines = h.frame().split('\n');
    const password = lines.findIndex((line) => line.includes('Password'));
    await h.click(lines[password]?.indexOf('Password') ?? -1, password);
    await h.type('?');
    await h.flush();
    const button = h.frame().split('\n').findIndex((line) => line.includes('Copy URL'));
    await h.click(h.frame().split('\n')[button]?.indexOf('Copy URL') ?? -1, button);
    expect(copied).toEqual([url, url.replace('@db.', '%3F@db.')]);
    expect(h.frame()).toContain('Edit connection');
  } finally {
    h.cleanup();
  }
});

test.each(['saved-secret', null])('edit dialog displays saved password %p', async (password) => {
  const service: ConnectionService = {
    list: async () => [{ id: 'pg', name: 'Saved PG', driver: 'postgres', options: {} }],
    readPassword: async () => ok(password),
    open: async () => err(new ConnectionError('not used')),
    save: async () => {},
    remove: async () => {},
  };
  const h = await renderTest(<Root connectionService={service} />);
  try {
    await h.until((frame) => frame.includes('Saved PG'));
    h.press('e');
    await h.until((frame) => frame.includes('Edit connection'));
    if (password) {
      await h.until((frame) => frame.includes('•'.repeat(password.length)));
      expect(h.frame()).not.toContain(password);
      h.ctrl('r');
      await h.until((frame) => frame.includes(password));
    } else {
      const line = h.frame().split('\n').find((line) => line.includes('Password'));
      expect(line).toContain('(^R reveal)');
      expect(line).not.toContain('(unchanged)');
      expect(line).not.toContain('•');
    }
  } finally {
    h.cleanup();
  }
});
