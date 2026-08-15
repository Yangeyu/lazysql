import { expect, test } from 'bun:test';
import { runQuery } from '../RunQuery.ts';
import { Capability, CapabilitySet } from '../../../domain/datasource/capabilities.ts';
import type { DataSource, Queryable } from '../../../domain/datasource/DataSource.ts';
import { ok } from '../../../shared/Result.ts';

test('runQuery forwards the caller cancellation signal to Queryable', async () => {
  const controller = new AbortController();
  let received: AbortSignal | undefined;
  const source: DataSource & Queryable = {
    id: 'queryable',
    connect: async () => ok(undefined),
    disconnect: async () => {},
    ping: async () => true,
    capabilities: () => new CapabilitySet([Capability.Query]),
    execute: async (_query, signal) => {
      received = signal;
      return { shape: 'tabular', columns: [], rows: [], truncated: false };
    },
  };

  const result = await runQuery(source, 'select 1', controller.signal);

  expect(result.ok).toBe(true);
  expect(received).toBe(controller.signal);
});
