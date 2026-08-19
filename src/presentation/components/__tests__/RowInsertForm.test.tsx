/**
 * RowInsertForm focus highlight: a focused picker field (reference / declared
 * enum) has no native <input> to draw the terminal cursor, so its value cell
 * must wear the canonical focusBg/focusFg surface — the same "you are here"
 * block a focused grid cell gets. Unfocused rows keep the flat panel look.
 */

import { test, expect } from 'bun:test';
import { testRender } from '@opentui/react/test-utils';
import { RowInsertForm } from '../RowInsertForm.tsx';
import type { RowInsertDraft } from '../../app/slices/rowInsert.ts';
import { theme } from '../../theme/theme.ts';

const rgb = (hex: string): number[] => [
  Number.parseInt(hex.slice(1, 3), 16),
  Number.parseInt(hex.slice(3, 5), 16),
  Number.parseInt(hex.slice(5, 7), 16),
];

const relation = {
  from: { namespace: 'public', name: 'tasks', kind: 'table' as const },
  to: { namespace: 'public', name: 'projects', kind: 'table' as const },
  columns: ['project_id'],
  refColumns: ['id'],
};

const draft = (index: number): RowInsertDraft => ({
  ref: { namespace: 'public', name: 'tasks', kind: 'table' },
  index,
  error: null,
  picker: null,
  fields: [
    {
      column: {
        name: 'project_id',
        dataType: 'INTEGER',
        nullable: false,
        isPrimaryKey: false,
        insertBehavior: { kind: 'required' },
      },
      source: { kind: 'reference', relation },
      input: { kind: 'omit' },
    },
    {
      column: {
        name: 'status',
        dataType: 'enum',
        nullable: true,
        isPrimaryKey: false,
        insertBehavior: { kind: 'nullable' },
        enumValues: ['open', 'done'],
      },
      source: { kind: 'user' },
      input: { kind: 'value', text: 'open' },
    },
  ],
});

const render = (index: number) =>
  testRender(
    <box position="relative" width={96} height={12} flexDirection="column">
      {Array.from({ length: 12 }, (_, i) => (
        <text key={i}>{'·'.repeat(96)}</text>
      ))}
      <RowInsertForm
        draft={draft(index)}
        hints="hints"
        termRows={12}
        termCols={96}
        onFieldInput={() => {}}
        onFieldSelect={() => {}}
        onSubmit={() => {}}
      />
    </box>,
    { width: 96, height: 12 },
  );

test('focused reference cell wears the focus surface; adjacent cells stay flat', async () => {
  const t = await render(0);
  await t.flush();
  const spans = t.captureSpans().lines.flatMap((line) => line.spans);

  const placeholder = spans.find((span) => span.text.includes('<Enter: choose projects>'));
  if (!placeholder) throw new Error('focused reference cell was not rendered');
  expect(placeholder.bg.toInts().slice(0, 3)).toEqual(rgb(theme.focusBg));
  expect(placeholder.fg.toInts().slice(0, 3)).toEqual(rgb(theme.focusFg));

  // The unfocused enum field already holds a value: cyan, but no focus surface.
  const side = spans.find((span) => span.text.includes('open'));
  if (!side) throw new Error('unfocused enum value was not rendered');
  expect(side.bg.toInts().slice(0, 3)).not.toEqual(rgb(theme.focusBg));
  expect(side.fg.toInts().slice(0, 3)).toEqual(rgb(theme.cyan));

  t.renderer.destroy();
});

test('a chosen enum value keeps cyan text on the focus surface when focused', async () => {
  const t = await render(1);
  await t.flush();
  const spans = t.captureSpans().lines.flatMap((line) => line.spans);

  const value = spans.find((span) => span.text.includes('open'));
  if (!value) throw new Error('focused enum value was not rendered');
  expect(value.bg.toInts().slice(0, 3)).toEqual(rgb(theme.focusBg));
  expect(value.fg.toInts().slice(0, 3)).toEqual(rgb(theme.cyan));

  // The reference row is now unfocused: placeholder reads muted, no surface.
  const placeholder = spans.find((span) => span.text.includes('<Enter: choose projects>'));
  if (!placeholder) throw new Error('unfocused reference cell was not rendered');
  expect(placeholder.bg.toInts().slice(0, 3)).not.toEqual(rgb(theme.focusBg));

  t.renderer.destroy();
});