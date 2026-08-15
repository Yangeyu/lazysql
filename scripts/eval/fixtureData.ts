/**
 * The logical NL→SQL evaluation fixture. It contains business facts only; each
 * database target owns its DDL and persistence representation. Keeping one data
 * definition makes cross-dialect results comparable without pretending their
 * type systems are identical.
 */

export interface FixtureUser {
  readonly id: number;
  readonly name: string;
  readonly email: string;
  readonly active: boolean;
  readonly createdAt: string;
}

export interface FixtureOrder {
  readonly id: number;
  readonly userId: number;
  readonly amount: number;
  readonly status: string;
  readonly placedAt: string;
}

export interface FixtureCourier {
  readonly id: number;
  readonly label: string;
}

export interface FixtureShipment {
  readonly id: number;
  readonly parcelOf: number;
  readonly handledBy: number;
  readonly dispatchedAt: string;
}

export interface FixtureTransfer {
  readonly id: number;
  readonly origin: number;
  readonly destination: number;
  readonly amount: number;
}

const FIRST = ['Alice', 'Bob', 'Carol', 'Dan', 'Eve', 'Frank', 'Grace', 'Heidi'];
const HEAVY = [12, 9, 8, 7, 6];
const STATUS_RUNS: ReadonlyArray<readonly [string, number]> = [
  ['paid', 120],
  ['pending', 75],
  ['shipped', 60],
  ['refunded', 45],
];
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

const day = (n: number): string =>
  `2026-${String(1 + (n % 12)).padStart(2, '0')}-${String(1 + (n % 27)).padStart(2, '0')}`;

const users: FixtureUser[] = Array.from({ length: 120 }, (_, index) => {
  const id = index + 1;
  return {
    id,
    name: `${FIRST[id % FIRST.length]} ${String.fromCharCode(65 + (id % 26))}.`,
    email: `user${id}@example.com`,
    active: id % 5 !== 0,
    createdAt: day(id),
  };
});

const owners: number[] = [];
HEAVY.forEach((count, index) => {
  for (let i = 0; i < count; i++) owners.push(index + 1);
});
for (let owner = HEAVY.length + 1; owners.length < 300; ) {
  owners.push(owner);
  owner = owner >= 100 ? HEAVY.length + 1 : owner + 1;
}

const statuses = STATUS_RUNS.flatMap(([status, count]) => Array<string>(count).fill(status));
const orders: FixtureOrder[] = Array.from({ length: 300 }, (_, index) => ({
  id: index + 1,
  userId: owners[index]!,
  amount: Math.round((10 + ((index + 1) * 7.3) % 500) * 100) / 100,
  status: statuses[(index * 7) % statuses.length]!,
  placedAt: day(index + 1),
}));

const couriers: FixtureCourier[] = COURIERS.map((label, index) => ({ id: index + 1, label }));
const shipments: FixtureShipment[] = [];
let parcel = 0;
COURIER_LOAD.forEach((load, index) => {
  for (let i = 0; i < load; i++) {
    parcel += 1;
    shipments.push({
      id: parcel,
      parcelOf: parcel,
      handledBy: index + 1,
      dispatchedAt: day(parcel),
    });
  }
});

const transfers: FixtureTransfer[] = [];
for (const [origin, count, amount] of TRANSFER_OUT) {
  for (let i = 0; i < count; i++) {
    transfers.push({
      id: transfers.length + 1,
      origin,
      destination: (origin % users.length) + 1,
      amount,
    });
  }
}

export const fixtureData = {
  users,
  orders,
  couriers,
  shipments,
  transfers,
} as const;
