#!/usr/bin/env bun
/**
 * Strict live-database contract gate. Unlike the normal `bun test` command,
 * this entrypoint owns the four Docker services and rejects a run containing
 * any skipped contract. The suites themselves keep their developer-friendly
 * unreachable => skip contract; release/CI uses this stricter orchestration.
 *
 * Usage:
 *   bun run test:contracts:live
 *   bun run test:contracts:live --down  # stop the services after the run
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { $ } from 'bun';

const ROOT = join(import.meta.dir, '..');
const COMPOSE_FILE = join(ROOT, 'docker-compose.test.yml');
const CONTRACT_SUITES = [
  'src/adapters/datasource/sql/__tests__/PostgresDataSource.test.ts',
  'src/adapters/datasource/sql/__tests__/MySqlDataSource.test.ts',
  'src/adapters/datasource/mongo/__tests__/MongoDataSource.test.ts',
  'src/adapters/datasource/redis/__tests__/RedisDataSource.test.ts',
] as const;

const downAfter = process.argv.includes('--down');
const reportDir = mkdtempSync(join(tmpdir(), 'lazysql-contracts-'));
const reportPath = join(reportDir, 'junit.xml');

$.cwd(ROOT);

const stopServices = async (): Promise<void> => {
  await $`docker compose -f ${COMPOSE_FILE} down`;
};

try {
  await $`docker compose -f ${COMPOSE_FILE} up -d --wait`;

  const proc = Bun.spawn(
    [
      'bun',
      'test',
      ...CONTRACT_SUITES,
      '--reporter=junit',
      `--reporter-outfile=${reportPath}`,
    ],
    {
      cwd: ROOT,
      stdout: 'inherit',
      stderr: 'inherit',
    },
  );
  const exitCode = await proc.exited;
  if (exitCode !== 0) process.exitCode = exitCode;

  const report = readFileSync(reportPath, 'utf8');
  const summary = /<testsuites\b[^>]*\btests="(\d+)"[^>]*\bfailures="(\d+)"[^>]*\bskipped="(\d+)"/.exec(report);
  if (!summary || summary[1] === undefined || summary[2] === undefined || summary[3] === undefined) {
    throw new Error('cannot read the live-contract JUnit summary');
  }
  const [tests, failures, skipped] = summary.slice(1).map(Number) as [number, number, number];
  if (skipped > 0) {
    throw new Error(`live contract gate skipped ${skipped}/${tests} tests`);
  }
  if (failures > 0 || exitCode !== 0) {
    throw new Error(`live contract gate failed ${failures}/${tests} tests`);
  }
  console.log(`\n✓ live contract gate: ${tests} passed · 0 skipped`);
} finally {
  rmSync(reportDir, { recursive: true, force: true });
  if (downAfter) await stopServices();
}
