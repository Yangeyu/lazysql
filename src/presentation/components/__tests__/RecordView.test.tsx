import React from 'react';
import { expect, mock, test } from 'bun:test';
import stringWidth from 'string-width';
import { renderTest } from '../../testing/renderTest.ts';
import { footerHints, type KeyFlags } from '../../keymap/keymap.ts';
import { RecordView } from '../RecordView.tsx';

const flags: KeyFlags = {
  queryable: true,
  nlAvailable: false,
  insertAvailable: false,
  errorAvailable: false,
  filterReturnAvailable: false,
  repairAvailable: false,
  cellEditAvailable: false,
  inspectorCopyAvailable: true,
  cellNullAvailable: false,
  cellEmptyAvailable: false,
  referenceClearAvailable: false,
};

const mount = (
  rows: number,
  cols: number,
  node: React.ReactNode,
) => renderTest(
  <box position="relative" width={cols} height={rows} flexDirection="column">
    {node}
  </box>,
  { width: cols, height: rows },
);

test('shows every field in result order and distinguishes duplicate names and empty values', async () => {
  const h = await mount(
    24,
    80,
    <RecordView
      columns={[
        { name: 'id', dataType: 'integer' },
        { name: 'label' },
        { name: 'label' },
        { name: 'empty' },
        { name: 'meta', dataType: 'json' },
      ]}
      row={[7, 'alpha', null, '', '{"active":true}']}
      rowNumber={7}
      offset={0}
      hints={footerHints('record', flags)}
      termRows={24}
      termCols={80}
      onScroll={() => {}}
      onViewport={() => {}}
    />,
  );
  await h.flush();

  const frame = h.frame();
  expect(frame).toContain('record');
  expect(frame).toContain('row 7 · 5 columns');
  const firstLabel = frame.indexOf('2  label');
  const secondLabel = frame.indexOf('3  label');
  expect(firstLabel).toBeGreaterThan(frame.indexOf('1  id'));
  expect(secondLabel).toBeGreaterThan(firstLabel);
  expect(frame).toContain('∅  (null)');
  expect(frame).toContain("''  (empty string)");
  expect(frame).toContain('"active": true');
  expect(frame).toContain('esc close record');
  h.cleanup();
});

test('uses a wider record panel when the terminal has room', async () => {
  const h = await mount(
    12,
    140,
    <RecordView
      columns={[{ name: 'id', dataType: 'integer' }]}
      row={[1]}
      rowNumber={1}
      offset={0}
      hints={footerHints('record', flags)}
      termRows={12}
      termCols={140}
      onScroll={() => {}}
      onViewport={() => {}}
    />,
  );
  await h.flush();

  const title = h.frame().split('\n').find((line) => line.includes('⊞ record'));
  if (!title) throw new Error('record title did not render');
  expect(title.lastIndexOf('│') - title.indexOf('│') + 1).toBe(120);
  h.cleanup();
});

test('shows a local-time annotation only for an instant column', async () => {
  const h = await mount(
    16,
    120,
    <RecordView
      columns={[
        { name: 'created_at', dataType: 'timestamptz', temporalKind: 'instant' },
        { name: 'scheduled_at', dataType: 'timestamp', temporalKind: 'localDateTime' },
      ]}
      row={['2026-08-27T02:30:00.000Z', '2026-08-27 02:30:00']}
      rowNumber={1}
      offset={0}
      hints={footerHints('record', flags)}
      termRows={16}
      termCols={120}
      onScroll={() => {}}
      onViewport={() => {}}
    />,
  );
  await h.flush();

  const frame = h.frame();
  expect(frame).toContain('2026-08-27T02:30:00.000Z  (local ');
  expect(frame).toContain('2026-08-27 02:30:00');
  expect(frame.match(/\(local /g)?.length).toBe(1);
  h.cleanup();
});

test('windows a tall record and remains bounded in a narrow terminal', async () => {
  const columns = Array.from({ length: 12 }, (_, index) => ({
    name: `field_${index}`,
  }));
  const row = columns.map((_, index) => `value-${index}-全球`);
  const onViewport = mock((_maxScroll: number) => {});
  const h = await mount(
    12,
    40,
    <RecordView
      columns={columns}
      row={row}
      rowNumber={1}
      offset={0}
      hints={footerHints('record', flags)}
      termRows={12}
      termCols={40}
      onScroll={() => {}}
      onViewport={onViewport}
    />,
  );
  await h.flush();

  const frame = h.frame();
  expect(frame).toContain('1  field_0');
  expect(frame).not.toContain('12  field_11');
  expect(frame).toContain('↓ more');
  expect(onViewport).toHaveBeenCalledWith(18);
  expect(frame.split('\n').every((line) => stringWidth(line) <= 40)).toBe(true);
  h.cleanup();
});
