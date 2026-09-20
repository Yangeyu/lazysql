import { expect, test } from 'bun:test';
import { Root } from '../Root.tsx';
import { renderTest } from '../../testing/renderTest.ts';
import type { ConnectionService } from '../../../application/ports/ConnectionService.ts';
import { ConnectionError } from '../../../domain/errors/errors.ts';
import { err, ok } from '../../../shared/Result.ts';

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
