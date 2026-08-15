/** Execution-based verdicts shared by every SQL dialect target. */

import {
  asTransactional,
  type Queryable,
  type Tx,
} from '../../src/domain/datasource/DataSource.ts';
import type { CellValue } from '../../src/domain/datasource/ResultSet.ts';
import { sql } from '../../src/domain/query/Query.ts';
import type { EvalCase } from './cases.ts';
import type { EvalVerdict } from './regressionGate.ts';
import type { EvalDatabase } from './targets.ts';

const norm = (rows: readonly (readonly CellValue[])[]): string =>
  JSON.stringify(
    rows.map((row) => row.map((value) => value === null ? 'NULL' : String(value)).sort())
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  );

export const judgeRead = async (
  queryable: Queryable,
  expected: string,
  got: string,
): Promise<[EvalVerdict, string]> => {
  if (!/^\s*(select|with)\b/i.test(got)) return ['wrong-shape', 'not a read query'];
  try {
    const rowsOf = async (text: string): Promise<readonly (readonly CellValue[])[]> =>
      (await queryable.execute(sql(text))).rows;
    const [want, have] = await Promise.all([rowsOf(expected), rowsOf(got)]);
    if (norm(want) === norm(have)) return ['ok', ''];

    const cell = (value: CellValue): string => value === null ? 'NULL' : String(value);
    const pool = have.map((row) => new Set(row.map(cell)));
    const covered = want.length === have.length && want.every((row) => {
      const index = pool.findIndex((cells) => row.every((value) => cells.has(cell(value))));
      if (index < 0) return false;
      pool.splice(index, 1);
      return true;
    });
    return covered
      ? ['extra-cols', '']
      : ['wrong-rows', `want ${want.length} rows, got ${have.length}`];
  } catch (error) {
    return ['exec-error', (error as Error).message.slice(0, 90)];
  }
};

export const judgeWrite = async (
  database: EvalDatabase,
  assertion: NonNullable<EvalCase['writeAssertion']>,
  got: string,
): Promise<[EvalVerdict, string]> => {
  const transactional = asTransactional(database.source);
  if (!transactional) return ['workflow-error', `${database.dialect} fixture is not transactional`];

  class RollbackVerdict extends Error {
    constructor(readonly value: [EvalVerdict, string]) {
      super('rollback eval write');
    }
  }

  try {
    await transactional.transaction(async (tx: Tx) => {
      const scalar = async (): Promise<number> => {
        const value = (await tx.execute(sql(assertion.query))).rows[0]?.[0];
        if (typeof value === 'number') return value;
        if (typeof value === 'bigint' || typeof value === 'string') return Number(value);
        throw new Error('write assertion must return one numeric cell');
      };
      const before = await scalar();
      const execution = await tx.execute(sql(got));
      if (execution.affected !== assertion.affected) {
        throw new RollbackVerdict([
          'wrong-rows',
          `affected ${execution.affected ?? 'unknown'} rows, expected ${assertion.affected}`,
        ]);
      }
      const delta = (await scalar()) - before;
      throw new RollbackVerdict(delta === assertion.delta
        ? ['ok', '']
        : ['wrong-rows', `postcondition delta ${delta}, expected ${assertion.delta}`]);
    });
    return ['workflow-error', 'write transaction committed instead of rolling back'];
  } catch (error) {
    if (error instanceof RollbackVerdict) return error.value;
    return ['exec-error', (error as Error).message.slice(0, 90)];
  }
};
