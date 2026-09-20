#!/usr/bin/env bun
/**
 * Cross-dialect execution-accuracy harness for NL→SQL. Every selected target
 * drives the real store → catalog → provider path, then judges generated SQL by
 * executing it against the target's own seeded fixture.
 *
 *   bun run eval
 *   bun run eval --targets sqlite,postgres,mysql --require-provider --require-targets
 *   bun run eval --update-baseline
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAppStore } from '../src/presentation/app/store.ts';
import { createSqlGenerator } from '../src/adapters/llm/createSqlGenerator.ts';
import type { ConnectionService } from '../src/application/ports/ConnectionService.ts';
import { sql } from '../src/domain/query/Query.ts';
import { ok } from '../src/shared/Result.ts';
import { casesFor, expectedFor, readCases, type EvalCase } from './eval/cases.ts';
import { fingerprint } from './eval/fingerprint.ts';
import { judgeRead, judgeWrite } from './eval/judge.ts';
import {
  evaluateRegressionGate,
  isPassingVerdict,
  parseBaseline,
  type EvalBaseline,
  type EvalIdentity,
  type EvalVerdict,
} from './eval/regressionGate.ts';
import {
  parseTargetList,
  targetFor,
  type EvalDatabase,
  type EvalDialect,
} from './eval/targets.ts';

interface CaseResult {
  readonly id: string;
  readonly verdict: EvalVerdict;
  readonly detail: string;
  readonly sql: string;
}

interface TargetRun {
  readonly dialect: EvalDialect;
  readonly results: readonly CaseResult[];
  readonly identity: EvalIdentity;
  readonly baseline: EvalBaseline | null;
}

const EVAL_DIR = join(import.meta.dir, 'eval');
const CASES_FILE = join(EVAL_DIR, 'cases.yaml');

const valueOf = (name: string): string | undefined => {
  const prefix = `${name}=`;
  const inline = process.argv.find((arg) => arg.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
};

const updateBaseline = process.argv.includes('--update-baseline');
const requireProvider = process.argv.includes('--require-provider');
const requireTargets = process.argv.includes('--require-targets');
const requestedTargets = parseTargetList(valueOf('--targets'));
const caseSet = readCases(CASES_FILE);
for (const dialect of requestedTargets) {
  if (!caseSet.targets.includes(dialect)) {
    throw new Error(`${CASES_FILE} does not declare target ${dialect}`);
  }
}

const generator = createSqlGenerator(process.env);
if (!generator) {
  if (requireProvider) {
    console.error('✗ no LLM API key configured');
    process.exit(1);
  }
  console.log('⚠ no LLM API key configured — skipping NL→SQL eval');
  process.exit(0);
}

const provider = (generator as { provider?: string }).provider ?? '?';
const model = (generator as { model?: string }).model ?? '?';

const baselinePath = (dialect: EvalDialect): string =>
  join(EVAL_DIR, `baseline.${dialect}.json`);

const readBaseline = (dialect: EvalDialect): EvalBaseline | null => {
  const path = baselinePath(dialect);
  return existsSync(path) ? parseBaseline(readFileSync(path, 'utf8')) : null;
};

const waitForCatalog = async (
  database: EvalDatabase,
): Promise<ReturnType<typeof createAppStore>> => {
  const service: ConnectionService = {
    readPassword: async () => ok(null),
    list: async () => [database.profile],
    open: async () => ok(database.source),
    save: async () => {},
    remove: async () => {},
  };
  const store = createAppStore({ connectionService: service, generator, initial: database.profile });
  await store.getState().init();
  store.getState().focusPane('editor');
  for (let i = 0; i < 400 && !store.getState().catalog; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (!store.getState().catalog) throw new Error('schema catalog did not become available');
  return store;
};

const validateGold = async (
  database: EvalDatabase,
  cases: readonly EvalCase[],
): Promise<void> => {
  const bad: string[] = [];
  for (const item of cases) {
    if (item.writeAssertion) continue;
    try {
      const expected = expectedFor(item, database.dialect);
      const result = await database.queryable.execute(sql(expected));
      if (result.rows.length === 0) bad.push(`${item.id}: gold returns no rows`);
    } catch (error) {
      bad.push(`${item.id}: gold failed — ${(error as Error).message.slice(0, 80)}`);
    }
  }
  if (bad.length > 0) {
    throw new Error(
      `gold set invalid for ${database.dialect}:\n${bad.map((item) => `  ${item}`).join('\n')}`,
    );
  }
};

const runCase = async (
  database: EvalDatabase,
  store: ReturnType<typeof createAppStore>,
  item: EvalCase,
): Promise<CaseResult> => {
  store.getState().setQuery('');
  if (item.kind === 'generate') {
    await store.getState().generateFromNl(item.nl);
  } else {
    store.getState().setQuery(item.statement);
    await store.getState().executeQuery();
    if (!store.getState().queryFailure) {
      return {
        id: item.id,
        verdict: 'workflow-error',
        detail: 'repair fixture statement did not fail',
        sql: item.statement,
      };
    }
    await store.getState().repairFailedQuery();
  }

  const state = store.getState();
  const got = state.queryText.trim();
  if (got === '' || (item.kind === 'repair' && state.queryFailure !== null)) {
    return {
      id: item.id,
      verdict: 'gen-error',
      detail: state.assistantError ?? 'provider returned no SQL draft',
      sql: got.replace(/\s+/g, ' '),
    };
  }
  const [verdict, detail] = item.writeAssertion
    ? await judgeWrite(database, item.writeAssertion, got)
    : await judgeRead(database.queryable, expectedFor(item, database.dialect), got);
  return { id: item.id, verdict, detail, sql: got.replace(/\s+/g, ' ') };
};

const runTarget = async (dialect: EvalDialect): Promise<TargetRun> => {
  const database = await targetFor(dialect).prepareMain();
  try {
    const cases = casesFor(caseSet, dialect);
    await validateGold(database, cases);
    const fixtureFingerprint = await fingerprint(database);
    const store = await waitForCatalog(database);
    const results: CaseResult[] = [];
    process.stdout.write(`\n${dialect.padEnd(10)} `);
    for (const item of cases) {
      const result = await runCase(database, store, item);
      results.push(result);
      process.stdout.write(isPassingVerdict(result.verdict) ? '.' : 'x');
    }
    const identity: EvalIdentity = {
      casesVersion: caseSet.version,
      fingerprint: fixtureFingerprint,
      provider,
      model,
      dialect,
    };
    return { dialect, results, identity, baseline: readBaseline(dialect) };
  } finally {
    await database.dispose();
  }
};

const runs: TargetRun[] = [];
const unavailable: string[] = [];
for (const dialect of requestedTargets) {
  try {
    runs.push(await runTarget(dialect));
  } catch (error) {
    const message = `${dialect}: ${(error as Error).message}`;
    if (requireTargets) unavailable.push(message);
    else console.log(`\n⚠ ${message} — skipping target`);
  }
}

if (unavailable.length > 0) {
  console.error(
    `\n✗ required eval targets unavailable:\n${unavailable.map((item) => `  ${item}`).join('\n')}`,
  );
  process.exit(1);
}
if (runs.length === 0) {
  console.error('\n✗ no eval target ran');
  process.exit(1);
}

let gateFailed = false;
for (const run of runs) {
  const passed = run.results.filter((result) => isPassingVerdict(result.verdict)).length;
  console.log(
    `\n\n${run.dialect} execution accuracy: ${passed}/${run.results.length}`
    + `  (provider: ${provider} · model: ${model} · fingerprint: ${run.identity.fingerprint})`,
  );
  for (const result of run.results) {
    console.log(
      `  ${isPassingVerdict(result.verdict) ? '✓' : '✗'} ${result.id.padEnd(20)}`
      + ` ${result.verdict}${result.detail ? ` — ${result.detail}` : ''}`,
    );
    if (!isPassingVerdict(result.verdict)) console.log(`      ${result.sql.slice(0, 160)}`);
  }
  const decision = evaluateRegressionGate(run.results, run.identity, run.baseline);
  for (const message of decision.messages) {
    console.log(`\n${decision.ok ? '✓' : '✗'} ${run.dialect}: ${message}`);
  }
  if (!decision.ok) gateFailed = true;
}

if (updateBaseline) {
  const failing = runs.find((run) =>
    run.results.some((result) => !isPassingVerdict(result.verdict))
  );
  if (failing || gateFailed) {
    console.error('\n✗ refusing to replace dialect baselines with a failing run');
    process.exit(1);
  }
  for (const run of runs) {
    const baseline: EvalBaseline = {
      ...run.identity,
      passed: run.results.length,
      total: run.results.length,
      verdicts: Object.fromEntries(run.results.map((result) => [result.id, result.verdict])),
    };
    const path = baselinePath(run.dialect);
    writeFileSync(path, JSON.stringify(baseline, null, 2) + '\n');
    console.log(`✓ baseline recorded → ${path}`);
  }
}

if (gateFailed) process.exit(1);
