#!/usr/bin/env bun
/**
 * Execution-accuracy harness for NL→SQL. The judge for any change to the prompt,
 * the schema context, or the provider adapters: without it, "this schema detail
 * should help the model" is an aesthetic claim, not a measured one.
 *
 * It drives the REAL path — createAppStore → buildCatalog → GenerateSql → the
 * configured provider — so what it scores is what a user gets, not a
 * reconstruction. Scoring is execution accuracy: run the model's SQL and the
 * golden SQL against the seeded database and compare result sets as a multiset
 * of row values, so column order and aliases don't matter but values do. Only
 * Reads compare result sets. Writes execute against an isolated fixture copy
 * and must satisfy a versioned postcondition, so formatting cannot affect the
 * verdict and the canonical seed is never mutated.
 *
 *   bun run seed && bun run eval
 *   bun run eval --update-baseline   # record this run as the new baseline
 *
 * Regression gate: a comparable run may not regress a previously-passing case
 * or its total score. A missing or non-comparable baseline requires a perfect
 * current run; malformed baselines fail before evaluation. Renew with
 * --update-baseline only after a fully passing intended change.
 *
 * Cases live in scripts/eval/cases.yaml so the set itself is versioned and
 * diffable; the script stays the referee, not the fixture.
 *
 * Skips (exit 0) when no LLM API key is configured or data/sample.db is absent —
 * same graceful-skip contract as the datasource contract tests.
 */

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { createAppStore } from '../src/presentation/app/store.ts';
import { createDataSource } from '../src/adapters/datasource/registry.ts';
import { createSqlGenerator } from '../src/adapters/llm/createSqlGenerator.ts';
import { asQueryable } from '../src/domain/datasource/DataSource.ts';
import { sql as query } from '../src/domain/query/Query.ts';
import type { ConnectionProfile } from '../src/domain/connection/ConnectionProfile.ts';
import type { ConnectionService } from '../src/application/ports/ConnectionService.ts';
import type { DataSource } from '../src/domain/datasource/DataSource.ts';
import type { CellValue } from '../src/domain/datasource/ResultSet.ts';
import {
  evaluateRegressionGate,
  isPassingVerdict,
  parseBaseline,
  type EvalBaseline,
  type EvalIdentity,
  type EvalVerdict,
} from './eval/regressionGate.ts';

const DB = 'data/sample.db';
const EVAL_DIR = join(import.meta.dir, 'eval');
const CASES_FILE = join(EVAL_DIR, 'cases.yaml');
const BASELINE_FILE = join(EVAL_DIR, 'baseline.json');
const updateBaseline = process.argv.includes('--update-baseline');

interface CaseBase {
  readonly id: string;
  /** The SQL construct this case exists to exercise — one new demand per case,
   *  so a failure localises instead of implicating everything at once. */
  readonly probes: string;
  /** Structural complexity, in the sense Spider-style benchmarks use it: how
   *  many clause kinds the answer must combine. */
  readonly level: 'easy' | 'medium' | 'hard';
  readonly expected: string;
  /** A write runs on an isolated fixture copy, must affect the declared number
   *  of rows, and must change this scalar by `delta`. */
  readonly writeAssertion?: {
    readonly query: string;
    readonly delta: number;
    readonly affected: number;
  };
}

type Case = CaseBase & (
  | { readonly kind: 'generate'; readonly nl: string }
  | { readonly kind: 'repair'; readonly statement: string }
);

interface CaseSet {
  readonly version: number;
  readonly cases: readonly Case[];
}

const isCase = (value: unknown): value is Case => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const c = value as Record<string, unknown>;
  const assertion = c.writeAssertion;
  const validAssertion = assertion === undefined || (
    typeof assertion === 'object'
    && assertion !== null
    && !Array.isArray(assertion)
    && typeof (assertion as Record<string, unknown>).query === 'string'
    && typeof (assertion as Record<string, unknown>).delta === 'number'
    && typeof (assertion as Record<string, unknown>).affected === 'number'
  );
  return typeof c.id === 'string'
    && typeof c.probes === 'string'
    && (c.level === 'easy' || c.level === 'medium' || c.level === 'hard')
    && typeof c.expected === 'string'
    && validAssertion
    && (
      (c.kind === 'generate' && typeof c.nl === 'string')
      || (c.kind === 'repair' && typeof c.statement === 'string')
    );
};

const readCases = (): CaseSet => {
  const raw = parse(readFileSync(CASES_FILE, 'utf8')) as {
    version?: unknown;
    cases?: readonly unknown[];
  };
  if (typeof raw.version !== 'number' || !Array.isArray(raw.cases) || raw.cases.length === 0) {
    throw new Error(`${CASES_FILE} is malformed — expected { version, cases }`);
  }
  const ids = new Set<string>();
  const cases: Case[] = [];
  for (const value of raw.cases) {
    if (!isCase(value) || ids.has(value.id)) {
      throw new Error(`${CASES_FILE} has an invalid or duplicate case`);
    }
    ids.add(value.id);
    cases.push(value);
  }
  return { version: raw.version, cases };
};

/**
 * The cases above are written against the `bun run seed` schema — users(id,
 * name, email, active, created_at), orders(id, user_id, amount, status,
 * placed_at), and the delivery sub-domain couriers(id, label), shipments(id,
 * parcel_of, handled_by, dispatched_at), transfers(id, origin, destination,
 * amount). They were designed against a dimension matrix rather than by
 * improvisation — see cases.yaml for the set and scripts/seed.ts for why the
 * fixture is skewed the way it is.
 *
 * The `-by-name` cases deserve one warning: they were written to measure whether
 * the model KNOWS a relation or infers it from a column called `user_id`, and
 * they do NOT — measured with no foreign keys in the prompt, all four still
 * passed. `handled_by` next to a table named `couriers` implies its target well
 * enough without being told. They stay as coverage; anything claiming to score
 * how relations reach the prompt has to mislead the reader of the name, or
 * force `origin` and `destination` to be told apart.
 *
 * Every question must have exactly ONE correct answer, which the fixture is
 * shaped to guarantee (see scripts/seed.ts) — where a ranking could tie, the
 * question asks for a strict maximum or names its tie-break, and a question that
 * groups by a column groups by one that identifies the row (duplicate names make
 * `GROUP BY name` and `GROUP BY id` two equally defensible answers). A question
 * with two defensible readings measures the question, not the model.
 */
const { version: casesVersion, cases } = readCases();

// ── skip contract ────────────────────────────────────────────────────────────
const generator = createSqlGenerator(process.env);
if (!generator) {
  console.log('⚠ no LLM API key configured — skipping NL→SQL eval');
  process.exit(0);
}
if (!existsSync(DB)) {
  console.log(`⚠ ${DB} missing — run \`bun run seed\` first; skipping NL→SQL eval`);
  process.exit(0);
}

// ── wiring: the real store, the real catalog build, the real generator ───────
const profile: ConnectionProfile = {
  id: 'eval',
  name: 'eval',
  driver: 'sqlite',
  options: { file: DB },
};
const created = await createDataSource(profile);
if (!created.ok) {
  console.error(`✗ cannot open ${DB}: ${created.error.message}`);
  process.exit(1);
}
const source: DataSource = created.value;
await source.connect();

const service: ConnectionService = {
  list: async () => [profile],
  open: async () => created,
  save: async () => {},
  remove: async () => {},
};
const store = createAppStore({ connectionService: service, generator, initial: profile });
await store.getState().init();
store.getState().focusPane('editor'); // lazily builds the schema catalog
for (let i = 0; i < 200 && !store.getState().catalog; i++) await new Promise((r) => setTimeout(r, 25));
if (!store.getState().catalog) {
  console.error('✗ schema catalog did not become available');
  await source.disconnect();
  process.exit(1);
}

const queryable = asQueryable(source);
if (!queryable) {
  console.error('✗ seeded source is not queryable');
  await source.disconnect();
  process.exit(1);
}

// ── scoring ──────────────────────────────────────────────────────────────────
const rowsOf = async (text: string): Promise<readonly (readonly CellValue[])[]> =>
  (await queryable.execute(query(text))).rows;

/** Row values as an order-insensitive multiset, so aliases and column order
 *  don't count against a semantically right answer. */
const norm = (rows: readonly (readonly CellValue[])[]): string =>
  JSON.stringify(
    rows.map((r) => r.map((v) => (v === null ? 'NULL' : String(v))).sort()).sort((a, b) =>
      JSON.stringify(a).localeCompare(JSON.stringify(b)),
    ),
  );

const judgeRead = async (expected: string, got: string): Promise<[EvalVerdict, string]> => {
  if (!/^\s*(select|with)\b/i.test(got)) return ['wrong-shape', 'not a read query'];
  try {
    const [want, have] = await Promise.all([rowsOf(expected), rowsOf(got)]);
    if (norm(want) === norm(have)) return ['ok', ''];
    // Semantically right but wider: every expected row must find its own,
    // not-yet-consumed superset row. Matching by row INDEX would be wrong —
    // where a ranking ties and the model omitted a tie-break, identical rows
    // arrive in a different order and a correct answer would score as a miss.
    const cell = (v: CellValue) => (v === null ? 'NULL' : String(v));
    const pool = have.map((r) => new Set(r.map(cell)));
    const covered =
      want.length === have.length &&
      want.every((w) => {
        const i = pool.findIndex((cells) => w.every((v) => cells.has(cell(v))));
        if (i < 0) return false;
        pool.splice(i, 1);
        return true;
      });
    return covered ? ['extra-cols', ''] : ['wrong-rows', `want ${want.length} rows, got ${have.length}`];
  } catch (e) {
    return ['exec-error', (e as Error).message.slice(0, 90)];
  }
};

const judgeWrite = async (
  assertion: NonNullable<Case['writeAssertion']>,
  got: string,
): Promise<[EvalVerdict, string]> => {
  const workDir = mkdtempSync(join(tmpdir(), 'lazysql-eval-'));
  const fixture = join(workDir, 'sample.db');
  copyFileSync(DB, fixture);
  const isolatedProfile: ConnectionProfile = {
    id: 'eval-write',
    name: 'eval-write',
    driver: 'sqlite',
    options: { file: fixture },
  };
  const isolated = await createDataSource(isolatedProfile);
  if (!isolated.ok) {
    rmSync(workDir, { recursive: true, force: true });
    return ['workflow-error', isolated.error.message.slice(0, 90)];
  }

  const isolatedSource = isolated.value;
  try {
    await isolatedSource.connect();
    const isolatedQueryable = asQueryable(isolatedSource);
    if (!isolatedQueryable) return ['workflow-error', 'isolated fixture is not queryable'];
    const scalar = async (): Promise<number> => {
      const value = (await isolatedQueryable.execute(query(assertion.query))).rows[0]?.[0];
      if (typeof value === 'number') return value;
      if (typeof value === 'bigint') return Number(value);
      throw new Error('write assertion must return one numeric cell');
    };
    const before = await scalar();
    const execution = await isolatedQueryable.execute(query(got));
    if (execution.affected !== assertion.affected) {
      return [
        'wrong-rows',
        `affected ${execution.affected ?? 'unknown'} rows, expected ${assertion.affected}`,
      ];
    }
    const after = await scalar();
    const delta = after - before;
    return delta === assertion.delta
      ? ['ok', '']
      : ['wrong-rows', `postcondition delta ${delta}, expected ${assertion.delta}`];
  } catch (error) {
    return ['exec-error', (error as Error).message.slice(0, 90)];
  } finally {
    try {
      await isolatedSource.disconnect();
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
};

// ── seed fingerprint ──────────────────────────────────────────────────────────
// SQLite file bytes contain storage metadata and are not reproducible across
// identical reseeds. Hash the ordered schema + every judged row instead: unlike
// row counts this catches value-only changes, while identical fixtures agree.
const fingerprint = async (): Promise<string> => {
  const statements: readonly [string, string][] = [
    [
      'schema',
      `SELECT type, name, tbl_name, sql FROM sqlite_master
       WHERE type IN ('table', 'index', 'view', 'trigger')
         AND name NOT LIKE 'sqlite_%'
       ORDER BY type, name`,
    ],
    ['users', 'SELECT * FROM users ORDER BY id'],
    ['orders', 'SELECT * FROM orders ORDER BY id'],
    ['couriers', 'SELECT * FROM couriers ORDER BY id'],
    ['shipments', 'SELECT * FROM shipments ORDER BY id'],
    ['transfers', 'SELECT * FROM transfers ORDER BY id'],
  ];
  const hash = createHash('sha256');
  const cell = (value: CellValue): string => {
    if (value === null) return 'null';
    if (value instanceof Uint8Array) return `bytes:${Buffer.from(value).toString('hex')}`;
    return `${typeof value}:${String(value)}`;
  };
  for (const [name, statement] of statements) {
    const result = await queryable.execute(query(statement));
    hash.update(JSON.stringify({
      name,
      columns: result.columns.map((column) => column.name),
      rows: result.rows.map((row) => row.map(cell)),
    }));
  }
  return hash.digest('hex');
};

const fingerprintOf = await fingerprint();

// ── baseline: the recorded known-good run, if any ────────────────────────────
const readBaseline = (): EvalBaseline | null => {
  if (!existsSync(BASELINE_FILE)) return null;
  return parseBaseline(readFileSync(BASELINE_FILE, 'utf8'));
};
const provider = (generator as { provider?: string }).provider ?? '?';
const model = (generator as { model?: string }).model ?? '?';
const identity: EvalIdentity = { casesVersion, fingerprint: fingerprintOf, provider, model };
const baseline = readBaseline();

// ── the golden set is verified before it is trusted ──────────────────────────
// A gold query that returns nothing cannot tell a right answer from a wrong one
// (both produce an empty set), and one that no longer runs means the fixture
// drifted. Either way the scores below would be meaningless, so fail loudly.
const badGold: string[] = [];
for (const c of cases) {
  if (c.writeAssertion) continue;
  try {
    if ((await rowsOf(c.expected)).length === 0) badGold.push(`${c.id}: gold returns no rows`);
  } catch (e) {
    badGold.push(`${c.id}: gold failed — ${(e as Error).message.slice(0, 80)}`);
  }
}
if (badGold.length > 0) {
  console.log('✗ the golden set is not valid against this database:');
  for (const b of badGold) console.log(`   ${b}`);
  console.log('  (re-run `bun run seed` if the fixture is stale)');
  process.exit(1);
}

// ── run ──────────────────────────────────────────────────────────────────────
const results: { id: string; verdict: EvalVerdict; detail: string; sql: string }[] = [];
for (const c of cases) {
  store.getState().setQuery('');
  if (c.kind === 'generate') {
    await store.getState().generateFromNl(c.nl);
  } else {
    store.getState().setQuery(c.statement);
    await store.getState().executeQuery();
    if (!store.getState().queryFailure) {
      results.push({
        id: c.id,
        verdict: 'workflow-error',
        detail: 'repair fixture statement did not fail',
        sql: c.statement,
      });
      process.stdout.write('!');
      continue;
    }
    await store.getState().repairFailedQuery();
  }
  const state = store.getState();
  const got = state.queryText.trim();
  if (got === '' || (c.kind === 'repair' && state.queryFailure !== null)) {
    results.push({
      id: c.id,
      verdict: 'gen-error',
      detail: state.assistantError ?? 'provider returned no SQL draft',
      sql: got.replace(/\s+/g, ' '),
    });
    process.stdout.write('!');
    continue;
  }
  const [verdict, detail] = c.writeAssertion
    ? await judgeWrite(c.writeAssertion, got)
    : await judgeRead(c.expected, got);
  results.push({ id: c.id, verdict, detail, sql: got.replace(/\s+/g, ' ') });
  process.stdout.write(isPassingVerdict(verdict) ? '.' : 'x');
}

const passed = results.filter((r) => isPassingVerdict(r.verdict)).length;
console.log(
  `\n\nexecution accuracy: ${passed}/${cases.length}  (provider: ${provider} · model: ${model} · fingerprint: ${fingerprintOf})\n`,
);
for (const r of results) {
  console.log(`  ${isPassingVerdict(r.verdict) ? '✓' : '✗'} ${r.id.padEnd(20)} ${r.verdict}${r.detail ? ` — ${r.detail}` : ''}`);
  if (!isPassingVerdict(r.verdict)) console.log(`      ${r.sql.slice(0, 160)}`);
}

if (updateBaseline) {
  if (passed !== cases.length) {
    console.error('\n✗ refusing to replace the baseline with a failing run');
    await source.disconnect();
    process.exit(1);
  }
  const next: EvalBaseline = {
    ...identity,
    passed,
    total: cases.length,
    verdicts: Object.fromEntries(results.map((result) => [result.id, result.verdict])),
  };
  writeFileSync(BASELINE_FILE, JSON.stringify(next, null, 2) + '\n');
  console.log(`\nbaseline recorded → ${BASELINE_FILE}`);
  await source.disconnect();
  process.exit(0);
}

const decision = evaluateRegressionGate(results, identity, baseline);
for (const message of decision.messages) {
  console.log(`\n${decision.ok ? '✓' : '✗'} ${message}`);
}
await source.disconnect();
if (!decision.ok) process.exit(1);
