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
 *
 * Skips (exit 0) when no LLM API key is configured or data/sample.db is absent —
 * same graceful-skip contract as the datasource contract tests.
 */

import { existsSync } from 'node:fs';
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

/**
 * Cases over the `bun run seed` schema — users(id, name, email, active,
 * created_at), orders(id, user_id, amount, status, placed_at), and the delivery
 * sub-domain couriers(id, label), shipments(id, parcel_of, handled_by,
 * dispatched_at), transfers(id, origin, destination, amount).
 *
 * Designed against a dimension matrix rather than by improvisation: filtering,
 * grouping, inner and outer joins, HAVING, subqueries, ordering and the write
 * path each get a case, and each case adds ONE demand to the ones before it.
 *
 * The `-by-name` cases add multi-table joins and a write that resolves a key by
 * lookup. They were written to measure whether the model KNOWS a relation or
 * infers it from a column called `user_id`, and they do NOT: measured with no
 * foreign keys in the prompt, all four still passed. `handled_by` next to a
 * table named `couriers` implies its target well enough without being told.
 * They stay as coverage; anything claiming to score how relations reach the
 * prompt has to mislead the reader of the name, or force `origin` and
 * `destination` to be told apart.
 *
 * Every question must have exactly ONE correct answer, which the fixture is
 * shaped to guarantee (see scripts/seed.ts) — where a ranking could tie, the
 * question asks for a strict maximum or names its tie-break, and a question that
 * groups by a column groups by one that identifies the row (duplicate names make
 * `GROUP BY name` and `GROUP BY id` two equally defensible answers). A question
 * with two defensible readings measures the question, not the model.
 *
 * `paid-orders` probes the one thing this schema cannot state: SQLite has no
 * enum, so nothing declares that `status` holds 'paid'. It is the canary for
 * value-level knowledge — a schema whose status words were domain-specific would
 * fail here, which is what a value-sampling capability would address.
 */
const CASES: readonly Case[] = [
  {
    id: 'filter-equality',
    probes: 'single table, equality filter, count',
    level: 'easy',
    nl: '有多少个未激活的用户？',
    expected: 'SELECT count(*) AS c FROM users WHERE active = 0',
  },
  {
    id: 'paid-orders',
    probes: 'value-level knowledge — an undeclared status vocabulary',
    level: 'easy',
    nl: '已支付的订单有几笔？',
    expected: "SELECT count(*) AS c FROM orders WHERE status = 'paid'",
  },
  {
    id: 'filter-range',
    probes: 'single table, range predicate',
    level: 'easy',
    nl: '金额超过 400 的订单有几笔？',
    expected: 'SELECT count(*) AS c FROM orders WHERE amount > 400',
  },
  {
    id: 'group-by',
    probes: 'grouping with a fully determined ordering',
    level: 'medium',
    nl: '每种订单状态各有多少笔？按笔数从多到少',
    expected: 'SELECT status, count(*) AS c FROM orders GROUP BY status ORDER BY c DESC',
  },
  {
    id: 'join-inner-max',
    probes: 'inner join + aggregate + strict maximum',
    level: 'medium',
    nl: '下单笔数最多的用户是谁？给出用户名和笔数',
    expected: `SELECT u.name, count(o.id) AS c FROM users u
               JOIN orders o ON o.user_id = u.id
               GROUP BY u.id, u.name ORDER BY c DESC LIMIT 1`,
  },
  {
    id: 'join-inner-filter',
    probes: 'inner join + filter + DISTINCT, ordered by a unique column',
    level: 'medium',
    nl: '有过退款订单的用户邮箱有哪些？按邮箱升序，最多十个',
    expected: `SELECT DISTINCT u.email FROM users u
               JOIN orders o ON o.user_id = u.id
               WHERE o.status = 'refunded' ORDER BY u.email LIMIT 10`,
  },
  {
    id: 'join-outer',
    probes: 'the inner/outer distinction — users with no matching orders',
    level: 'medium',
    nl: '有多少个用户一笔订单都没有下过？',
    expected: `SELECT count(*) AS c FROM users u
               WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.user_id = u.id)`,
  },
  {
    id: 'having',
    probes: 'grouping filtered by an aggregate (HAVING)',
    level: 'hard',
    nl: '下单超过 5 笔的用户有哪些？给出用户名和笔数，按笔数从多到少',
    expected: `SELECT u.name, count(o.id) AS c FROM users u
               JOIN orders o ON o.user_id = u.id
               GROUP BY u.id, u.name HAVING count(o.id) > 5 ORDER BY c DESC`,
  },
  {
    id: 'subquery-aggregate',
    probes: 'scalar subquery in a predicate',
    level: 'hard',
    nl: '有多少笔订单的金额高于所有订单的平均金额？',
    expected: 'SELECT count(*) AS c FROM orders WHERE amount > (SELECT avg(amount) FROM orders)',
  },
  {
    id: 'join-sum-max',
    probes: 'inner join + SUM + strict maximum',
    level: 'hard',
    nl: '消费总金额最高的用户是谁？给出用户名和总金额',
    expected: `SELECT u.name, sum(o.amount) AS total FROM users u
               JOIN orders o ON o.user_id = u.id
               GROUP BY u.id, u.name ORDER BY total DESC LIMIT 1`,
  },
  {
    id: 'join-by-name',
    probes: 'a join whose key column names nothing about its target',
    level: 'medium',
    nl: '每个承运商配送了多少个包裹？给出承运商名称和数量，按数量从多到少',
    expected: `SELECT c.label, COUNT(*) AS parcels
                 FROM shipments s JOIN couriers c ON c.id = s.handled_by
                GROUP BY c.id, c.label ORDER BY parcels DESC`,
  },
  {
    id: 'two-keys-one-table',
    probes: 'two declared keys into the SAME table — which column is which',
    level: 'hard',
    nl: '转出金额最多的用户是谁？给出用户名和转出总额',
    expected: `SELECT u.name, SUM(t.amount) AS total
                 FROM transfers t JOIN users u ON u.id = t.origin
                GROUP BY u.id, u.name ORDER BY total DESC LIMIT 1`,
  },
  {
    id: 'two-hop-by-name',
    probes: 'chaining two joins, one of them keyed by an uninformative name',
    level: 'hard',
    nl: '哪个用户的订单发出的包裹最多？给出用户名和包裹数',
    expected: `SELECT u.name, COUNT(*) AS parcels
                 FROM shipments s JOIN orders o ON o.id = s.parcel_of
                 JOIN users u ON u.id = o.user_id
                GROUP BY u.id, u.name ORDER BY parcels DESC LIMIT 1`,
  },
  {
    id: 'insert-order',
    probes: 'write path — resolving a foreign key by lookup, not by invention',
    level: 'hard',
    nl: '给邮箱是 user1@example.com 的用户新增一笔金额 100 的待处理订单',
    expected: '',
    writeShape: ['insert into orders', 'select id from users', 'user1@example.com'],
  },
  {
    id: 'insert-by-name',
    probes: 'write path — a foreign key the column name does not announce',
    level: 'hard',
    nl: '为订单 250 登记一个由 Aurora Freight 配送的包裹，发出日期 2026-03-01',
    expected: '',
    writeShape: ['insert into shipments', 'couriers', 'aurora freight'],
  },
];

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

// ── the golden set is verified before it is trusted ──────────────────────────
// A gold query that returns nothing cannot tell a right answer from a wrong one
// (both produce an empty set), and one that no longer runs means the fixture
// drifted. Either way the scores below would be meaningless, so fail loudly.
const badGold: string[] = [];
for (const c of CASES) {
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
for (const c of CASES) {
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
console.log(`\n\nexecution accuracy: ${passed}/${CASES.length}  (provider: ${(generator as { provider?: string }).provider ?? '?'})\n`);
for (const r of results) {
  console.log(`  ${OK.includes(r.verdict) ? '✓' : '✗'} ${r.id.padEnd(20)} ${r.verdict}${r.detail ? ` — ${r.detail}` : ''}`);
  if (!OK.includes(r.verdict)) console.log(`      ${r.sql.slice(0, 160)}`);
}

await source.disconnect();
process.exit(passed === CASES.length ? 0 : 1);
