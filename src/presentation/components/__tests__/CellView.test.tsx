/**
 * CellView render tests: the inspector pretty-prints JSON, shows the column and
 * type header, and windows long values with a scroll indicator.
 *
 * CellView floats via <Overlay> (an absolute box). `mount` gives it a sized
 * relative background — the same shape the App provides — so the overlay
 * composites over visible content.
 */

import React from 'react';
import { test, expect, mock } from 'bun:test';
import { renderTest } from '../../testing/renderTest.ts';
import { CellView } from '../CellView.tsx';
import { footerHints, type KeyFlags } from '../../keymap/keymap.ts';

const flags: KeyFlags = {
  queryable: true,
  nlAvailable: false,
  insertAvailable: false,
  errorAvailable: false,
  filterReturnAvailable: false,
  repairAvailable: false,
  cellEditAvailable: true,
  inspectorCopyAvailable: true,
  cellNullAvailable: false,
  cellEmptyAvailable: false,
  referenceClearAvailable: false,
};
const viewHints = footerHints('cell', flags);
const editHints = footerHints('cellEdit', flags);

const mount = (rows: number, cols: number, node: React.ReactNode) =>
  renderTest(
    <box position="relative" width={cols} height={rows} flexDirection="column">
      {Array.from({ length: rows }, (_, i) => (
        <text key={i}>{'·'.repeat(cols)}</text>
      ))}
      {node}
    </box>,
    { width: cols, height: rows },
  );

test('pretty-prints a JSON cell with column + type header', async () => {
  const h = await mount(
    24,
    80,
    <CellView
      column="meta"
      value={'{"k":"v","items":[1,2,3]}'}
      offset={0}
      mode="view"
      hints={viewHints}
      termRows={24}
      termCols={80}
      onScroll={() => {}}
      onViewport={() => {}}
      onEditSubmit={() => {}}
    />,
  );
  await h.flush();
  const frame = h.frame();
  expect(frame).toContain('cell'); // badge
  expect(frame).toContain('meta'); // column
  expect(frame).toContain('json'); // detected type
  expect(frame).toContain('"k": "v"'); // structured formatting
  expect(frame).toContain('esc close cell'); // keymap-generated view footer
  h.cleanup();
});

test('view mode annotates an instant with local time', async () => {
  const h = await mount(
    12,
    100,
    <CellView
      column="created_at"
      value="2026-08-27T02:30:00.000Z"
      temporalKind="instant"
      offset={0}
      mode="view"
      hints={viewHints}
      termRows={12}
      termCols={100}
      onScroll={() => {}}
      onViewport={() => {}}
      onEditSubmit={() => {}}
    />,
  );
  await h.flush();

  expect(h.frame()).toContain('2026-08-27T02:30:00.000Z  (local ');
  h.cleanup();
});

test('windows a tall value and shows a "more" indicator', async () => {
  const value = Array.from({ length: 50 }, (_, i) => `line-${i}`).join('\n');
  const onViewport = mock((_maxScroll: number) => {});
  const h = await mount(
    14,
    44,
    <CellView column="body" value={value} offset={0} mode="view" hints={viewHints} termRows={14} termCols={44} onScroll={() => {}} onViewport={onViewport} onEditSubmit={() => {}} />,
  );
  await h.flush();
  const frame = h.frame();
  expect(frame).toContain('line-0');
  expect(frame).not.toContain('line-40'); // beyond the window
  expect(frame).toContain('more'); // scroll hint
  expect(onViewport).toHaveBeenCalledWith(42);
  h.cleanup();
});

test('the panel geometry stays stable while the same value scrolls', async () => {
  const value = Array.from({ length: 50 }, (_, i) => `line-${i}`).join('\n');
  const cell = (offset: number) => (
    <CellView column="body" value={value} offset={offset} mode="view" hints={viewHints} termRows={20} termCols={50} onScroll={() => {}} onViewport={() => {}} onEditSubmit={() => {}} />
  );
  const dims = async (offset: number): Promise<[number, number]> => {
    const h = await mount(20, 50, cell(offset));
    await h.flush();
    const lines = h.frame().split('\n');
    h.cleanup();
    return [lines.length, Math.max(...lines.map((l) => l.length))];
  };
  // Same rows and width at offset 0 and offset 10 → no reflow when scrolling.
  expect(await dims(0)).toEqual(await dims(10));
});

test('edit mode seeds the textarea with the RAW value (not pretty-printed)', async () => {
  const h = await mount(
    16,
    60,
    <CellView
      column="meta"
      value={'{"k":"v"}'}
      offset={0}
      mode="edit"
      seed={{ kind: 'value', text: '{"k":"v"}' }}
      allowNull
      allowEmpty
      hints={editHints}
      termRows={16}
      termCols={60}
      onScroll={() => {}}
      onViewport={() => {}}
      onEditSubmit={() => {}}
    />,
  );
  await h.flush();
  const frame = h.frame();
  expect(frame).toContain('{"k":"v"}'); // raw, verbatim
  expect(frame).not.toContain('"k": "v"'); // NOT the view-mode pretty form
  expect(frame).toContain(editHints); // keymap-generated edit footer
  h.cleanup();
});

test('typing into an explicit NULL draft turns it into a text value', async () => {
  const submit = mock(() => {});
  const h = await mount(
    16,
    60,
    <CellView
      column="body"
      value={null}
      offset={0}
      mode="edit"
      seed={{ kind: 'null' }}
      allowNull
      allowEmpty
      hints="^S save · ^N null · ^E empty"
      termRows={16}
      termCols={60}
      onScroll={() => {}}
      onViewport={() => {}}
      onEditSubmit={submit}
    />,
  );
  await h.flush();
  expect(h.frame()).toContain('edit · NULL');
  await h.type('hello');
  await h.flush();
  expect(h.frame()).not.toContain('edit · NULL');
  h.ctrl('s');
  await h.flush();
  expect(submit).toHaveBeenCalledWith({ kind: 'value', text: 'hello' });
  h.cleanup();
});

test('^N and ^E choose NULL and empty string without sharing a sentinel', async () => {
  const submitNull = mock(() => {});
  const nullDraft = await mount(
    16,
    60,
    <CellView
      column="body"
      value="memo"
      offset={0}
      mode="edit"
      seed={{ kind: 'value', text: 'memo' }}
      allowNull
      allowEmpty
      hints="^S save · ^N null · ^E empty"
      termRows={16}
      termCols={60}
      onScroll={() => {}}
      onViewport={() => {}}
      onEditSubmit={submitNull}
    />,
  );
  await nullDraft.flush();
  nullDraft.ctrl('n');
  await nullDraft.flush();
  expect(nullDraft.frame()).toContain('edit · NULL');
  nullDraft.ctrl('s');
  await nullDraft.flush();
  expect(submitNull).toHaveBeenCalledWith({ kind: 'null' });
  nullDraft.cleanup();

  const submitEmpty = mock(() => {});
  const emptyDraft = await mount(
    16,
    60,
    <CellView
      column="body"
      value={null}
      offset={0}
      mode="edit"
      seed={{ kind: 'null' }}
      allowNull
      allowEmpty
      hints="^S save · ^N null · ^E empty"
      termRows={16}
      termCols={60}
      onScroll={() => {}}
      onViewport={() => {}}
      onEditSubmit={submitEmpty}
    />,
  );
  await emptyDraft.flush();
  emptyDraft.ctrl('e');
  emptyDraft.ctrl('s');
  await emptyDraft.flush();
  expect(emptyDraft.frame()).not.toContain('edit · NULL');
  expect(submitEmpty).toHaveBeenCalledWith({ kind: 'value', text: '' });
  emptyDraft.cleanup();
});
