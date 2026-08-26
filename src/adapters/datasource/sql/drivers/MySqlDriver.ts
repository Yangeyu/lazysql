/**
 * MySqlDriver — SqlDriver backed by mysql2 (works with MySQL and MariaDB). Uses
 * the text-protocol `query()` with `rowsAsArray` so rows come back positional,
 * matching RawResult directly. Only this module imports mysql2. (DIP)
 */

import { createPool } from 'mysql2/promise';
import type { Pool, FieldPacket } from 'mysql2/promise';
import type { PoolOptions } from 'mysql2';
import type { SqlDriver, RawResult, RunFn } from '../Driver.ts';
import { ConnectionError } from '../../../../domain/errors/errors.ts';

export class MySqlDriver implements SqlDriver {
  private pool: Pool | null = null;
  private cancelPool: Pool | null = null;

  constructor(private readonly config: PoolOptions | string) {}

  async connect(): Promise<void> {
    // connectionLimit: 1, not a pool: a pool scatters statements across
    // sessions, so session-scoped state (TEMP tables, SET/@vars, multi-statement
    // BEGIN…COMMIT) would vanish between queries. Single-user UI ⇒ serialised.
    const options: PoolOptions = typeof this.config === 'string'
      ? { uri: this.config }
      : this.config;
    // DATE/DATETIME are wall-clock values, not instants. Returning their wire
    // text prevents mysql2 from assigning the workstation offset and silently
    // shifting them through JS Date → ISO. TIMESTAMP remains a Date because it
    // represents an instant and is normalized at the adapter boundary.
    const poolOptions: PoolOptions = {
      ...options,
      connectionLimit: 1,
      dateStrings: ['DATE', 'DATETIME'],
    };
    this.pool = createPool(poolOptions);
    // Query cancellation must travel over a different server connection: the
    // data connection is busy until its statement stops. This pool stays lazy
    // and opens only when AbortSignal actually fires.
    this.cancelPool = createPool(poolOptions);
    const conn = await this.pool.getConnection();
    conn.release();
  }

  async disconnect(): Promise<void> {
    await Promise.all([this.pool?.end(), this.cancelPool?.end()]);
    this.pool = null;
    this.cancelPool = null;
  }

  async ping(): Promise<boolean> {
    try {
      const conn = await this.requirePool().getConnection();
      await conn.ping();
      conn.release();
      return true;
    } catch {
      return false;
    }
  }

  async run(
    text: string,
    params: ReadonlyArray<unknown>,
    signal?: AbortSignal,
  ): Promise<RawResult> {
    if (signal?.aborted) throw new Error('operation aborted');
    const conn = await this.requirePool().getConnection();
    let aborted = false;
    let rejectAbort: ((reason: Error) => void) | null = null;
    const abortResult = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const cancel = (): void => {
      aborted = true;
      // threadId comes from the driver, not user input. KILL QUERY stops only
      // the current statement and leaves the session usable once it settles.
      void this.requireCancelPool()
        .query(`KILL QUERY ${conn.threadId}`)
        .catch(() => {});
      rejectAbort?.(new Error('operation aborted'));
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const query = conn.query({
      sql: text,
      values: params as unknown[],
      rowsAsArray: true,
    });
    try {
      if (signal?.aborted) cancel();
      const [result, fields] = await (signal
        ? Promise.race([query, abortResult])
        : query);
      return toRaw(result, fields);
    } finally {
      signal?.removeEventListener('abort', cancel);
      // After abort, do not hand a still-busy connection back to the pool. The
      // server query's own promise releases it once KILL QUERY has settled.
      if (aborted) void query.then(() => conn.release(), () => conn.release());
      else conn.release();
    }
  }

  async transaction<T>(fn: (run: RunFn) => Promise<T>): Promise<T> {
    const conn = await this.requirePool().getConnection();
    const run: RunFn = async (text, params) => {
      const [result, fields] = await conn.query({
        sql: text,
        values: params as unknown[],
        rowsAsArray: true,
      });
      return toRaw(result, fields);
    };
    try {
      await conn.beginTransaction();
      const out = await fn(run);
      await conn.commit();
      return out;
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
  }

  private requirePool(): Pool {
    if (!this.pool) throw new ConnectionError('mysql driver not connected');
    return this.pool;
  }

  private requireCancelPool(): Pool {
    if (!this.cancelPool) throw new ConnectionError('mysql driver not connected');
    return this.cancelPool;
  }
}

/** Wire type code → MySqlDialect type-name vocabulary. Only types a consumer
 *  actually reads are mapped (null = unknown is the contract). */
const MYSQL_TYPE_NAMES: Record<number, string> = {
  7: 'timestamp',
  10: 'date',
  11: 'time',
  12: 'datetime',
  14: 'newdate',
  245: 'json', // MYSQL_TYPE_JSON — declared JSON columns and JSON expressions
};

/** Map a mysql2 result into RawResult: SELECT → rows, write → affectedRows. */
const toRaw = (result: unknown, fields: FieldPacket[] | undefined): RawResult => {
  if (Array.isArray(result)) {
    const packets = (fields ?? []) as FieldPacket[];
    return {
      columns: packets.map((f) => f.name),
      columnTypes: packets.map((f) => MYSQL_TYPE_NAMES[f.type ?? -1] ?? null),
      rows: result as unknown[][],
    };
  }
  const header = result as { affectedRows?: number };
  return { columns: [], rows: [], affected: header.affectedRows };
};
