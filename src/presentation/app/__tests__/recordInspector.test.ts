import { expect, test } from 'bun:test';
import { ok } from '../../../shared/Result.ts';
import type { ConnectionService } from '../../../application/ports/ConnectionService.ts';
import { createAppStore } from '../store.ts';

const service: ConnectionService = {
  readPassword: async () => ok(null),
  list: async () => [],
  open: async () => {
    throw new Error('not used');
  },
  save: async () => {},
  remove: async () => {},
};

test('openRecord freezes the current loaded row and its absolute browse position', () => {
  const store = createAppStore({ connectionService: service });
  store.setState({
    surface: 'browse',
    page: { offset: 100, limit: 100 },
    total: 250,
    gridRow: 1,
    gridCol: 1,
    result: {
      shape: 'tabular',
      columns: [{ name: 'id' }, { name: 'name' }],
      rows: [[101, 'Ada'], [102, 'Grace']],
      truncated: false,
    },
  });

  store.getState().openRecord();
  const opened = store.getState().inspector;
  expect(opened?.kind).toBe('record');
  if (opened?.kind !== 'record') throw new Error('record inspector did not open');
  expect(opened.rowNumber).toBe(102);
  expect(opened.columns.map((column) => column.name)).toEqual(['id', 'name']);
  expect(opened.row).toEqual([102, 'Grace']);

  store.setState({
    gridRow: 0,
    result: {
      shape: 'tabular',
      columns: [{ name: 'id' }, { name: 'name' }],
      rows: [[999, 'changed']],
      truncated: false,
    },
  });
  const frozen = store.getState().inspector;
  expect(frozen?.kind === 'record' ? frozen.row : null).toEqual([102, 'Grace']);

  store.getState().scrollInspector(3);
  expect(store.getState().inspector?.offset).toBe(3);
  store.getState().closeInspector();
  expect(store.getState().inspector).toBeNull();
});

test('query records number rows inside the result instead of reusing a browse page offset', () => {
  const store = createAppStore({ connectionService: service });
  store.setState({
    surface: 'query',
    page: { offset: 300, limit: 100 },
    gridRow: 1,
    result: {
      shape: 'tabular',
      columns: [{ name: 'total' }],
      rows: [[10], [20]],
      truncated: false,
    },
  });

  store.getState().openRecord();

  const opened = store.getState().inspector;
  expect(opened?.kind === 'record' ? opened.rowNumber : null).toBe(2);
});

test('openValue freezes the selected column temporal semantics', () => {
  const store = createAppStore({ connectionService: service });
  store.setState({
    gridRow: 0,
    gridCol: 0,
    result: {
      shape: 'tabular',
      columns: [{ name: 'created_at', temporalKind: 'instant' }],
      rows: [['2026-08-27T02:30:00.000Z']],
      truncated: false,
    },
  });

  store.getState().openValue();
  expect(store.getState().inspector).toMatchObject({
    kind: 'cell',
    column: 'created_at',
    temporalKind: 'instant',
  });
});

test('inspector scrolling clamps to the reported viewport', () => {
  const store = createAppStore({ connectionService: service });
  store.setState({
    gridRow: 0,
    result: {
      shape: 'tabular',
      columns: [{ name: 'id' }],
      rows: [[1]],
      truncated: false,
    },
  });
  store.getState().openRecord();

  store.getState().setInspectorViewport(4);
  store.getState().scrollInspector(100);
  expect(store.getState().inspector?.offset).toBe(4);

  store.getState().scrollInspector(-1);
  expect(store.getState().inspector?.offset).toBe(3);

  store.getState().setInspectorViewport(2);
  expect(store.getState().inspector?.offset).toBe(2);

  store.getState().closeInspector();
  expect(store.getState().inspectorMaxScroll).toBeNull();
});
