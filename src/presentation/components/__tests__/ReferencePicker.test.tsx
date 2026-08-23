/**
 * ReferencePicker row shape: the human-readable label leads; the declared key
 * (what ⏎ binds) follows when width allows. Rows without a readable column (or
 * whose label IS the key) show the key alone.
 */

import { test, expect } from 'bun:test';
import { renderTest } from '../../testing/renderTest.ts';
import { ReferencePicker } from '../ReferencePicker.tsx';
import type { ReferencePickerState } from '../../app/referencePicker.ts';

const relation = {
  from: { namespace: 'public', name: 'tasks', kind: 'table' as const },
  to: { namespace: 'public', name: 'projects', kind: 'table' as const },
  columns: ['project_id'],
  refColumns: ['id'],
};

const state = (over: Partial<ReferencePickerState> = {}): ReferencePickerState => ({
  request: { onChoose: () => {} },
  relation,
  phase: 'list',
  query: '',
  appliedQuery: '',
  searchColumn: 'title',
  labelColumns: ['title'],
  result: {
    shape: 'tabular',
    columns: [{ name: 'id' }, { name: 'title' }],
    rows: [['0e0f5153-2415-4663-9141-a1b2', '根据brief竞品分析']],
    truncated: false,
  },
  index: 0,
  page: { offset: 0, limit: 20 },
  total: 1,
  loading: false,
  error: null,
  ...over,
});

const render = (picker: ReferencePickerState) => renderTest(
  <ReferencePicker
    picker={picker}
    hints="⏎ bind · / search · esc back"
    termRows={24}
    termCols={96}
    onQuery={() => {}}
    onSearch={() => {}}
    onSelect={() => {}}
    onChoose={() => {}}
  />,
  { width: 96, height: 24 },
);

test('the readable label leads the row; the bound key follows it', async () => {
  const h = await render(state());
  await h.flush();
  const frame = await h.waitForFrame((f) => f.includes('0e0f5153'));
  expect(frame).toContain('根据brief竞品分析 · 0e0f5153-2415-4663-9141-a1b2');
  expect(frame).not.toContain('0e0f5153-2415-4663-9141-a1b2 · 根据brief竞品分析');
  h.cleanup();
});

test('a row with no readable columns shows the key alone', async () => {
  const h = await render(state({ labelColumns: [], searchColumn: 'id' }));
  await h.flush();
  const frame = await h.waitForFrame((f) => f.includes('0e0f5153'));
  const rowLine = frame.split('\n').find((line) => line.includes('0e0f5153'));
  expect(rowLine).toBeDefined();
  expect(rowLine).not.toContain('·');
  h.cleanup();
});

test('a readable natural key is shown once, not duplicated with a separator', async () => {
  const h = await render(state({ labelColumns: ['id'], searchColumn: 'id' }));
  await h.flush();
  const frame = await h.waitForFrame((f) => f.includes('0e0f5153'));
  expect(frame).not.toContain('0e0f5153-2415-4663-9141-a1b2 · 0e0f5153-2415-4663-9141-a1b2');
  const rowLine = frame.split('\n').find((line) => line.includes('0e0f5153'));
  expect(rowLine).toBeDefined();
  expect(rowLine).not.toContain('·');
  h.cleanup();
});
