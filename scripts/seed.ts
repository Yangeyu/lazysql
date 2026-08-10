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

const insertUser = db.prepare(
  'INSERT INTO users (name, email, active, created_at) VALUES (?, ?, ?, ?)',
);
const insertOrder = db.prepare(
  'INSERT INTO orders (user_id, amount, status, placed_at) VALUES (?, ?, ?, ?)',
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
});
tx();

const users = db.query('SELECT COUNT(*) AS n FROM users').get() as { n: number };
const orders = db.query('SELECT COUNT(*) AS n FROM orders').get() as { n: number };
db.close();

console.log(`✓ seeded ${DB_PATH}: ${users.n} users, ${orders.n} orders`);
