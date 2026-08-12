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
 * SELECT is ever executed; a generated write is judged structurally.
 *
 *   bun run seed && bun run eval
 *   bun run eval --update-baseline   # record this run as the new baseline
 *
 * Regression gate: once scripts/eval/baseline.json exists, a run that makes a
 * previously-ok case fail (or drops the total) exits 1 — provider/model and the
 * seed's row-count fingerprint must match the baseline's, otherwise the run is
 * not comparable and the gate is skipped (same graceful-skip contract as the
 * datasource contract tests). Renew with --update-baseline after an intended
 * change; baseline.json is a git file, so its diff is the capability history.
 *
 * Cases live in scripts/eval/cases.yaml so the set itself is versioned and
 * diffable; the script stays the referee, not the fixture.
 *
 * Skips (exit 0) when no LLM API key is configured or data/sample.db is absent —
 * same graceful-skip contract as the datasource contract tests.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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

const DB = 'data/sample.db';
const EVAL_DIR = join(import.meta.dir, 'eval');
const CASES_FILE = join(EVAL_DIR, 'cases.yaml');
const BASELINE_FILE = join(EVAL_DIR, 'baseline.json');
const updateBaseline = process.argv.includes('--update-baseline');

interface Case {
  readonly id: string;
  /** The SQL construct this case exists to exercise — one new demand per case,
   *  so a failure localises instead of implicating everything at once. */
  readonly probes: string;
  /** Structural complexity, in the sense Spider-style benchmarks use it: how
   *  many clause kinds the answer must combine. */
  readonly level: 'easy' | 'medium' | 'hard';
  readonly nl: string;
  readonly expected: string;
  /** Substrings the generated write must contain; presence-checked, never run. */
  readonly writeShape?: readonly string[];
}

interface CaseSet {
  readonly version: number;
  readonly cases: readonly Case[];
}

const readCases = (): CaseSet => {
  const raw = parse(readFileSync(CASES_FILE, 'utf8')) as {
    version?: unknown;
    cases?: readonly Case[];
  };
  if (typeof raw.version !== 'number' || !Array.isArray(raw.cases)) {
    throw new Error(`${CASES_FILE} is malformed — expected { version, cases }`);
  }
  return { version: raw.version, cases: raw.cases };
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
  console.log(`⚠ cannot open ${DB}: ${created.error.message}`);
  process.exit(0);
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

const queryable = asQueryable(source);
if (!queryable) {
  console.log('⚠ seeded source is not queryable — skipping');
  process.exit(0);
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

type Verdict = 'ok' | 'extra-cols' | 'wrong-rows' | 'exec-error' | 'wrong-shape' | 'gen-error';

const judgeRead = async (expected: string, got: string): Promise<[Verdict, string]> => {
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

const judgeWrite = (shape: readonly string[], got: string): [Verdict, string] => {
  const low = got.toLowerCase();
  const missing = shape.filter((s) => !low.includes(s.toLowerCase()));
  return missing.length === 0 ? ['ok', ''] : ['wrong-shape', `missing ${missing.join(', ')}`];
};

// ── seed fingerprint ──────────────────────────────────────────────────────────
// The row counts the cases assume. The baseline is per-case over a specific
// fixture, so a fixture that changed (even if the schema didn't) invalidates it:
// a question that used to be "which is the max" can tie under new data, and
// judging either answer right or wrong without saying why is noise. Content is
// compared rather than a seed-script version constant, so a change that forgets
// to bump the constant still cannot silently adopt the old verdicts.
const fingerprint = async (): Promise<string> => {
  const counts: string[] = [];
  for (const t of ['users', 'orders', 'couriers', 'shipments', 'transfers']) {
    const rows = await rowsOf(`SELECT count(*) AS n FROM ${t}`);
    counts.push(String(rows[0]?.[0] ?? '?'));
  }
  return counts.join('/');
};

const fingerprintOf = await fingerprint();

// ── baseline: the recorded known-good run, if any ────────────────────────────
interface Baseline {
  readonly casesVersion: number;
  readonly fingerprint: string;
  readonly provider: string;
  readonly model: string;
  readonly passed: number;
  readonly total: number;
  /** Verdicts per case id at record time. */
  readonly verdicts: Record<string, Verdict>;
}
const readBaseline = (): Baseline | null => {
  if (!existsSync(BASELINE_FILE)) return null;
  try {
    return JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) as Baseline;
  } catch {
    console.log(`⚠ ${BASELINE_FILE} unreadable — starting fresh (no gate)`);
    return null;
  }
};
const provider = (generator as { provider?: string }).provider ?? '?';
const model = (generator as { model?: string }).model ?? '?';
const baseline = readBaseline();

// ── the golden set is verified before it is trusted ──────────────────────────
// A gold query that returns nothing cannot tell a right answer from a wrong one
// (both produce an empty set), and one that no longer runs means the fixture
// drifted. Either way the scores below would be meaningless, so fail loudly.
const badGold: string[] = [];
for (const c of cases) {
  if (c.writeShape) continue;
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
const results: { id: string; verdict: Verdict; detail: string; sql: string }[] = [];
for (const c of cases) {
  store.setState({ queryText: '', nlExplanation: null });
  await store.getState().generateFromNl(c.nl);
  const got = store.getState().queryText.trim();
  if (got === '') {
    results.push({ id: c.id, verdict: 'gen-error', detail: store.getState().queryError ?? 'empty', sql: '' });
    process.stdout.write('!');
    continue;
  }
  const [verdict, detail] = c.writeShape
    ? judgeWrite(c.writeShape, got)
    : await judgeRead(c.expected, got);
  results.push({ id: c.id, verdict, detail, sql: got.replace(/\s+/g, ' ') });
  process.stdout.write(verdict === 'ok' || verdict === 'extra-cols' ? '.' : 'x');
}

const OK: readonly Verdict[] = ['ok', 'extra-cols'];
const passed = results.filter((r) => OK.includes(r.verdict)).length;
console.log(
  `\n\nexecution accuracy: ${passed}/${cases.length}  (provider: ${provider} · model: ${model} · fingerprint: ${fingerprintOf})\n`,
);
for (const r of results) {
  console.log(`  ${OK.includes(r.verdict) ? '✓' : '✗'} ${r.id.padEnd(20)} ${r.verdict}${r.detail ? ` — ${r.detail}` : ''}`);
  if (!OK.includes(r.verdict)) console.log(`      ${r.sql.slice(0, 160)}`);
}

const byId = new Map(results.map((r) => [r.id, r.verdict]));
const fail = (): never => process.exit(1);

// ── gate: a previously-ok case regressing is a failure, not a score dip ──────
// Comparability is structural: same cases, same fixture, same provider/model.
// Anything else means the run is a different experiment, and comparing verdicts
// would be noise — skip the gate the way unreachable suites skip themselves.
const gate = (): boolean => {
  if (!baseline) {
    console.log('\nno baseline yet — record one with `bun run eval --update-baseline`');
    return true;
  }
  if (
    baseline.casesVersion !== casesVersion ||
    baseline.fingerprint !== fingerprintOf ||
    baseline.provider !== provider ||
    baseline.model !== model
  ) {
    console.log(
      `\n⚠ baseline (v${baseline.casesVersion} · ${baseline.provider}/${baseline.model} · ${baseline.fingerprint}) ` +
        `does not match this run — gate skipped; renew with --update-baseline`,
    );
    return true;
  }
  const regressed = results.filter((r) => {
    const was = baseline.verdicts[r.id];
    return was !== undefined && OK.includes(was) && !OK.includes(r.verdict);
  });
  const overallDown = passed < baseline.passed;
  if (regressed.length === 0 && !overallDown) {
    console.log(`\nbaseline held (${passed}/${cases.length}) — no regression`);
    return true;
  }
  if (regressed.length > 0) {
    console.log('\n✗ regression vs baseline (was ok, now fails):');
    for (const r of regressed) console.log(`   ${r.id} — ${r.verdict}${r.detail ? ` (${r.detail})` : ''}`);
  }
  if (overallDown) {
    console.log(`\n✗ overall score dropped: baseline ${baseline.passed}/${baseline.total}, now ${passed}/${cases.length}`);
  }
  console.log('  (renew the baseline only for an INTENDED change: `bun run eval --update-baseline`)');
  return false;
};

if (updateBaseline) {
  const next: Baseline = {
    casesVersion,
    fingerprint: fingerprintOf,
    provider,
    model,
    passed,
    total: cases.length,
    verdicts: Object.fromEntries(byId),
  };
  writeFileSync(BASELINE_FILE, JSON.stringify(next, null, 2) + '\n');
  console.log(`\nbaseline recorded → ${BASELINE_FILE}`);
  await source.disconnect();
  process.exit(passed === cases.length ? 0 : 1);
}

await source.disconnect();
if (!gate()) fail();
