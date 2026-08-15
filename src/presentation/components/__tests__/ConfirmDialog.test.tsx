/**
 * The confirm dialog echoes the exact SQL it will run and, for a CASCADE, lists
 * every dependent object it would also drop — so the user approves with full
 * sight of the blast radius. Rendered through the OpenTUI test renderer.
 */

import { test, expect } from 'bun:test';
import { renderTest } from '../../testing/renderTest.ts';
import { ConfirmDialog } from '../ConfirmDialog.tsx';

test('a danger CASCADE confirm shows the statement and names every dependent', async () => {
  const h = await renderTest(
    <ConfirmDialog
      title="Other objects depend on it — drop them too?"
      statement={'DROP TABLE "public"."widget" CASCADE;'}
      details={['view order_summary', 'view audit_log']}
      tone="danger"
      termRows={24}
      termCols={90}
      offset={0}
      onScroll={() => {}}
      onViewport={() => {}}
    />,
    { width: 90, height: 24 },
  );
  await h.flush();
  await h.flush();
  const frame = h.frame();
  expect(frame).toContain('⚠ confirm'); // danger emphasis
  expect(frame).toContain('drop them too?');
  expect(frame).toContain('DROP TABLE "public"."widget" CASCADE;'); // exact SQL echoed
  expect(frame).toContain('also drops:');
  expect(frame).toContain('view order_summary');
  expect(frame).toContain('view audit_log');
  expect(frame).toContain('y confirm');
  h.cleanup();
});

test('a normal confirm omits the danger marker and the dependents block', async () => {
  const h = await renderTest(
    <ConfirmDialog
      title="Update name in users?"
      statement="UPDATE users SET name = 'x' WHERE id=1"
      tone="normal"
      termRows={24}
      termCols={90}
      offset={0}
      onScroll={() => {}}
      onViewport={() => {}}
    />,
    { width: 90, height: 24 },
  );
  await h.flush();
  await h.flush();
  const frame = h.frame();
  expect(frame).toContain('Update name in users?');
  expect(frame).not.toContain('⚠');
  expect(frame).not.toContain('also drops:');
  h.cleanup();
});

test('a short terminal scrolls instead of dropping the tail of a confirmation', async () => {
  let maxScroll = 0;
  const details = Array.from({ length: 20 }, (_, index) => `dependent-${index}`);
  const render = (offset: number) => renderTest(
    <ConfirmDialog
      title="Cascade?"
      statement="DROP TABLE t CASCADE"
      details={details}
      tone="danger"
      termRows={10}
      termCols={50}
      offset={offset}
      onScroll={() => {}}
      onViewport={(max) => { maxScroll = max; }}
    />,
    { width: 50, height: 10 },
  );

  const top = await render(0);
  await top.flush();
  expect(top.frame()).toContain('j/k scroll');
  expect(maxScroll).toBeGreaterThan(0);
  top.cleanup();

  const bottom = await render(999);
  await bottom.flush();
  expect(bottom.frame()).toContain('dependent-19');
  bottom.cleanup();
});
