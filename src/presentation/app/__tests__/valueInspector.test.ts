import { expect, mock, test } from 'bun:test';
import React from 'react';
import { renderTest } from '../../testing/renderTest.ts';
import { StoreContext } from '../context.ts';
import { App } from '../App.tsx';
import { createAppStore } from '../store.ts';
import type { DataSource, ValueReadable } from '../../../domain/datasource/DataSource.ts';
import type { ValueContent } from '../../../domain/datasource/value.ts';
import { Capability, CapabilitySet } from '../../../domain/datasource/capabilities.ts';
import type { ConnectionService } from '../../../application/ports/ConnectionService.ts';
import { ok } from '../../../shared/Result.ts';

const reference = { title: 'records', path: ['records'] };
const openStore = async (readValue: ValueReadable['readValue']) => {
  const source: DataSource & ValueReadable = {
    id: 'values', connect: async () => ok(undefined), disconnect: async () => {}, ping: async () => true,
    capabilities: () => new CapabilitySet([Capability.ValueRead]), readValue,
  };
  const profile = { id: 'values', name: 'Values', driver: 'redis' as const, options: {} };
  const service: ConnectionService = {
    readPassword: async () => ok(null), list: async () => [profile],
    open: async () => ok(source), save: async () => {}, remove: async () => {},
  };
  const store = createAppStore({ connectionService: service, initial: profile });
  await store.getState().init();
  store.setState({ status: 'ready', error: null, focus: 'grid', gridCol: 1,
    current: { kind: 'keyspace', name: 'records' }, result: {
      shape: 'keyvalue', columns: [{ name: 'key' }, { name: 'value' }],
      rows: [['records', '(hash: 1)']], valueRefs: [[null, reference]], truncated: false,
    },
  });
  return store;
};

test('cell and record resolve the same content instead of reopening previews', async () => {
  const content = '{"job:1":"complete stored value"}';
  const read = mock<ValueReadable['readValue']>(async () => ({ value: content, truncated: false }));
  const store = await openStore(read);
  const s = store.getState;
  await s().openValue();
  expect(s().inspector).toMatchObject({ kind: 'cell', value: content, readOnly: true });
  s().beginEdit();
  expect(s().inspector).toMatchObject({ kind: 'cell', mode: 'view' });
  s().closeInspector();
  await s().openRecord();
  expect(s().inspector).toMatchObject({ kind: 'record', row: ['records', content] });
  expect(read.mock.calls).toHaveLength(2);
  expect(read.mock.calls.every(([ref]) => ref === reference)).toBe(true);
  s().closeInspector();
  expect(s().gridCol).toBe(1);
});

test('v shows resolved record content; Enter uses the ordinary inspector and protects incomplete reads', async () => {
  let finish: (content: ValueContent) => void = () => {};
  const content = '{"status":"pending"}';
  const store = await openStore(async () => new Promise((resolve) => { finish = resolve; }));
  store.setState({ init: async () => {} });
  const write = mock(() => {});
  const h = await renderTest(React.createElement(StoreContext.Provider, { value: store },
    React.createElement(App, { clipboard: { write } })), { width: 60, height: 18 });
  try {
    await h.flush();
    h.press('v');
    await h.until((frame) => frame.includes('Loading'));
    finish({ value: content, truncated: false });
    await h.until((frame) => frame.includes('pending'));
    h.press('y');
    await h.flush();
    expect(write).toHaveBeenCalledWith(JSON.stringify({ fields: [
      { name: 'key', value: 'records' }, { name: 'value', value: content },
    ] }, null, 2));
    h.press('q');
    await h.until(() => store.getState().inspector === null);
    h.enter();
    await h.until((frame) => frame.includes('Loading'));
    finish({ value: content, truncated: true, notice: 'Incomplete collection: 100 of 200 members. Text clipped at 65536 bytes (90000 bytes before clipping).' });
    h.resize(40, 12);
    await h.until((frame) => frame.includes('TRUNCATED') && frame.includes('pending'));
    h.press('y');
    h.press('e');
    await h.flush();
    expect(write).toHaveBeenCalledTimes(1);
    expect(store.getState().inspector).toMatchObject({ kind: 'cell', mode: 'view', truncated: true });
  } finally {
    h.cleanup();
  }
});

test('closing a record read cancels ownership; read errors never masquerade as content', async () => {
  let finish: (content: ValueContent) => void = () => {};
  let signal: AbortSignal | undefined;
  const store = await openStore(async (_reference, abort) => {
    signal = abort;
    return new Promise((resolve) => { finish = resolve; });
  });
  const pending = store.getState().openRecord();
  expect(store.getState().inspector).toMatchObject({ kind: 'valueLoad', state: 'loading' });
  store.getState().closeInspector();
  expect(signal?.aborted).toBe(true);
  finish({ value: 'late response', truncated: false });
  await pending;
  expect(store.getState().inspector).toBeNull();

  const failed = await openStore(async () => { throw new Error('key no longer exists'); });
  await failed.getState().openRecord();
  expect(failed.getState().inspector).toMatchObject({
    kind: 'valueLoad', state: 'error', message: 'key no longer exists',
  });
});
