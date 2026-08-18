/**
 * The enum picker renders the column's declared values with the slice's filter,
 * so the highlighted row and the visible list can never disagree. Like CellView,
 * it mounts over a sized relative background — the shape the App provides — so
 * the Overlay and its focused filter input composite over visible content.
 */

import { test, expect } from 'bun:test';
import { renderTest } from '../../testing/renderTest.ts';
import { EnumPicker } from '../EnumPicker.tsx';
import type { RowInsertDraft, EnumPickerState } from '../../app/slices/rowInsert.ts';

const draft: RowInsertDraft = {
  ref: { name: 'tasks', kind: 'table' },
  fields: [{
    column: {
      name: 'status',
      dataType: 'enum',
      nullable: false,
      isPrimaryKey: false,
      insertBehavior: { kind: 'required' },
      enumValues: ['draft', 'live', 'archived', ''],
    },
    source: { kind: 'user' },
    input: { kind: 'omit' },
  }],
  index: 0,
  error: null,
};

const picker = (over: Partial<EnumPickerState> = {}): EnumPickerState => ({
  fieldIndex: 0,
  query: '',
  index: 0,
  ...over,
});

const render = (state: EnumPickerState) => renderTest(
  <box position="relative" width={90} height={24} flexDirection="column">
    {Array.from({ length: 24 }, (_, i) => (
      <text key={i}>{'·'.repeat(90)}</text>
    ))}
    <EnumPicker
      draft={draft}
      picker={state}
      hints="⏎ choose · esc back"
      termRows={24}
      termCols={90}
      onQuery={() => {}}
      onSelect={() => {}}
      onChoose={() => {}}
    />
  </box>,
  { width: 90, height: 24 },
);

test('the picker lists every declared value with the first highlighted', async () => {
  const h = await render(picker());
  await h.flush();
  await h.flush();
  const frame = h.frame();
  expect(frame).toContain('choose '); // badge + column title
  expect(frame).toContain('status');
  expect(frame).toContain('draft');
  expect(frame).toContain('live');
  expect(frame).toContain('archived');
  expect(frame).toContain("''"); // the empty-string member is quoted so the row reads
  expect(frame).toContain('1/4 of 4 values');
  h.cleanup();
});

test('the filter narrows the list and the count; no match shows an empty state', async () => {
  const h = await render(picker({ query: 'li' }));
  await h.flush();
  await h.flush();
  expect(h.frame()).toContain('live');
  expect(h.frame()).toContain('1/1 of 4 values');
  h.cleanup();

  const empty = await render(picker({ query: 'nope' }));
  await empty.flush();
  await empty.flush();
  expect(empty.frame()).toContain('no matching values');
  empty.cleanup();
});