/**
 * Seed a sample SQLite database for development and the Phase 0 demo.
 * Run with: `bun run seed`  → writes ./data/sample.db
 */

import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { fixtureData } from './eval/fixtureData.ts';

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
  'INSERT INTO users (id, name, email, active, created_at) VALUES (?, ?, ?, ?, ?)',
);
const insertOrder = db.prepare(
  'INSERT INTO orders (id, user_id, amount, status, placed_at) VALUES (?, ?, ?, ?, ?)',
);
const insertCourier = db.prepare('INSERT INTO couriers (id, label) VALUES (?, ?)');
const insertShipment = db.prepare(
  'INSERT INTO shipments (id, parcel_of, handled_by, dispatched_at) VALUES (?, ?, ?, ?)',
);
const insertTransfer = db.prepare(
  'INSERT INTO transfers (id, origin, destination, amount) VALUES (?, ?, ?, ?)',
);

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
const tx = db.transaction(() => {
  for (const user of fixtureData.users) {
    insertUser.run(user.id, user.name, user.email, user.active, user.createdAt);
  }
  for (const order of fixtureData.orders) {
    insertOrder.run(
      order.id,
      order.userId,
      order.amount,
      order.status,
      order.placedAt,
    );
  }
  for (const courier of fixtureData.couriers) insertCourier.run(courier.id, courier.label);
  for (const shipment of fixtureData.shipments) {
    insertShipment.run(
      shipment.id,
      shipment.parcelOf,
      shipment.handledBy,
      shipment.dispatchedAt,
    );
  }
  for (const transfer of fixtureData.transfers) {
    insertTransfer.run(
      transfer.id,
      transfer.origin,
      transfer.destination,
      transfer.amount,
    );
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
