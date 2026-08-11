/**
 * Seed a sample SQLite database for development and the Phase 0 demo.
 * Run with: `bun run seed`  → writes ./data/sample.db
 */

import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';

const DB_PATH = 'data/sample.db';

mkdirSync('data', { recursive: true });

const db = new Database(DB_PATH, { create: true });

db.exec('PRAGMA journal_mode = WAL;');
db.exec('DROP TABLE IF EXISTS transfers;');
db.exec('DROP TABLE IF EXISTS shipments;');
db.exec('DROP TABLE IF EXISTS couriers;');
db.exec('DROP TABLE IF EXISTS orders;');
db.exec('DROP TABLE IF EXISTS users;');

db.exec(`
  CREATE TABLE users (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    email      TEXT NOT NULL UNIQUE,
    active     INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
`);

db.exec(`
  CREATE TABLE orders (
    id       INTEGER PRIMARY KEY,
    user_id  INTEGER NOT NULL REFERENCES users(id),
    amount   REAL NOT NULL,
    status   TEXT NOT NULL,
    placed_at TEXT NOT NULL
  );
`);

/**
 * A delivery sub-domain, three tables deep and with foreign-key columns not
 * named after what they reference: `parcel_of`, `handled_by`, `origin`,
 * `destination`. `transfers` declares two keys into the same table.
 *
 * It was built to separate "the model was TOLD the relation" from "the model
 * guessed it from the column name", which `orders.user_id → users(id)` cannot.
 * MEASURED, it does not separate them: with no keys in the prompt at all, the
 * model still joined `handled_by` to `couriers` and `origin` to `users`. A name
 * that does not contain its target can still imply it — `handled_by` beside a
 * table called `couriers` is not a guess so much as a reading. Telling the two
 * apart needs a name that MISLEADS, or a question that forces the two keys into
 * `users` to be told apart (ask for money received, not sent).
 *
 * So these tables earn their place as ordinary coverage — multi-table joins and
 * a write that resolves a key by lookup — and not as a probe for how relations
 * reach the prompt. Left here because the negative result is worth keeping.
 */
db.exec(`
  CREATE TABLE couriers (
    id    INTEGER PRIMARY KEY,
    label TEXT NOT NULL
  );
`);

db.exec(`
  CREATE TABLE shipments (
    id            INTEGER PRIMARY KEY,
    parcel_of     INTEGER NOT NULL REFERENCES orders(id),
    handled_by    INTEGER NOT NULL REFERENCES couriers(id),
    dispatched_at TEXT NOT NULL
  );
`);

db.exec(`
  CREATE TABLE transfers (
    id          INTEGER PRIMARY KEY,
    origin      INTEGER NOT NULL REFERENCES users(id),
    destination INTEGER NOT NULL REFERENCES users(id),
    amount      REAL NOT NULL
  );
`);

const insertUser = db.prepare(
  'INSERT INTO users (name, email, active, created_at) VALUES (?, ?, ?, ?)',
);
const insertOrder = db.prepare(
  'INSERT INTO orders (user_id, amount, status, placed_at) VALUES (?, ?, ?, ?)',
);
const insertCourier = db.prepare('INSERT INTO couriers (label) VALUES (?)');
const insertShipment = db.prepare(
  'INSERT INTO shipments (parcel_of, handled_by, dispatched_at) VALUES (?, ?, ?)',
);
const insertTransfer = db.prepare(
  'INSERT INTO transfers (origin, destination, amount) VALUES (?, ?, ?)',
);

const FIRST = ['Alice', 'Bob', 'Carol', 'Dan', 'Eve', 'Frank', 'Grace', 'Heidi'];

const day = (n: number) =>
  `2026-${String(1 + (n % 12)).padStart(2, '0')}-${String(1 + (n % 27)).padStart(2, '0')}`;

/**
 * Orders are deliberately UNEVEN, because this database is also the fixture for
 * `bun run eval` and an evaluation question must have exactly one right answer.
 * A uniform distribution cannot give that: every "which is the most" ties, and
 * if every user holds orders then an inner and an outer join return identical
 * rows, leaving that distinction impossible to test.
 *
 *   - orders per user strictly descend at the top (12, 9, 8, 7, 6) → unique max
 *   - users 101–120 have no orders at all → inner and outer joins differ
 *   - statuses are skewed (120/75/60/45) → exactly one most-common status
 */
const HEAVY = [12, 9, 8, 7, 6];
const ORDER_OWNER: number[] = [];
HEAVY.forEach((n, i) => {
  for (let k = 0; k < n; k++) ORDER_OWNER.push(i + 1);
});
for (let owner = HEAVY.length + 1; ORDER_OWNER.length < 300; ) {
  ORDER_OWNER.push(owner);
  owner = owner >= 100 ? HEAVY.length + 1 : owner + 1;
}

const STATUS_RUNS: ReadonlyArray<readonly [string, number]> = [
  ['paid', 120],
  ['pending', 75],
  ['shipped', 60],
  ['refunded', 45],
];
const STATUS_POOL = STATUS_RUNS.flatMap(([s, n]) => Array<string>(n).fill(s));

/**
 * The delivery sub-domain is skewed for the same reason orders are: every
 * question over it must have exactly one right answer.
 *
 *   - parcels per courier strictly descend (80, 60, 40, 20) → unique busiest
 *   - only orders 1–200 ship at all → a join over shipments is not the identity
 *   - transfers OUT strictly descend by both count and total (5×100, 4×110,
 *     3×120, 2×130, 1×140) → "most transferred out" is unique under either
 *     reading, so the question cannot be measuring its own ambiguity
 */
const COURIERS = ['Aurora Freight', 'Borealis Post', 'Cinder Lines', 'Delta Haul'];
const COURIER_LOAD = [80, 60, 40, 20];
/** [origin user, how many transfers, amount each] */
const TRANSFER_OUT: ReadonlyArray<readonly [number, number, number]> = [
  [3, 5, 100],
  [7, 4, 110],
  [11, 3, 120],
  [2, 2, 130],
  [5, 1, 140],
];

const tx = db.transaction(() => {
  for (let i = 1; i <= 120; i++) {
    const name = `${FIRST[i % FIRST.length]} ${String.fromCharCode(65 + (i % 26))}.`;
    insertUser.run(name, `user${i}@example.com`, i % 5 === 0 ? 0 : 1, day(i));
  }
  for (let i = 0; i < 300; i++) {
    insertOrder.run(
      ORDER_OWNER[i]!,
      Math.round((10 + ((i + 1) * 7.3) % 500) * 100) / 100,
      // 7 is coprime with 300, so this permutes the pool: the skew is preserved
      // while statuses stay mixed across users instead of arriving in blocks.
      STATUS_POOL[(i * 7) % 300]!,
      day(i + 1),
    );
  }
  for (const label of COURIERS) insertCourier.run(label);
  let parcel = 0;
  COURIER_LOAD.forEach((load, i) => {
    for (let k = 0; k < load; k++) {
      parcel += 1;
      insertShipment.run(parcel, i + 1, day(parcel));
    }
  });
  for (const [origin, count, each] of TRANSFER_OUT) {
    // Any recipient but the sender; the questions never ask about the far side,
    // so its only job is to keep the second key into `users` honest.
    for (let k = 0; k < count; k++) insertTransfer.run(origin, (origin % 120) + 1, each);
  }
});
tx();

const count = (table: string): number =>
  (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
const summary = ['users', 'orders', 'couriers', 'shipments', 'transfers']
  .map((t) => `${count(t)} ${t}`)
  .join(', ');
db.close();

console.log(`✓ seeded ${DB_PATH}: ${summary}`);
