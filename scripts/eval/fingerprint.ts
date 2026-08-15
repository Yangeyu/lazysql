/** Fingerprint the schema and complete judged rows through datasource ports. */

import { createHash } from 'node:crypto';
import { asIntrospectable } from '../../src/domain/datasource/DataSource.ts';
import type { CellValue } from '../../src/domain/datasource/ResultSet.ts';
import { columnsOf, objectRefKey } from '../../src/domain/datasource/schema.ts';
import { sql } from '../../src/domain/query/Query.ts';
import type { EvalDatabase } from './targets.ts';

const TABLES = ['users', 'orders', 'couriers', 'shipments', 'transfers'] as const;

const cell = (value: CellValue): string => {
  if (value === null) return 'null';
  if (value instanceof Uint8Array) return `bytes:${Buffer.from(value).toString('hex')}`;
  return `${typeof value}:${String(value)}`;
};

export const fingerprint = async (database: EvalDatabase): Promise<string> => {
  const introspectable = asIntrospectable(database.source);
  if (!introspectable) throw new Error(`${database.dialect} fixture is not introspectable`);
  const snapshot = await introspectable.introspect();
  const tables = snapshot.objects.filter((ref) => ref.kind === 'table' && TABLES.includes(ref.name as typeof TABLES[number]));
  tables.sort((a, b) => objectRefKey(a).localeCompare(objectRefKey(b)));
  if (tables.length !== TABLES.length) {
    throw new Error(`${database.dialect} fixture exposes ${tables.length}/${TABLES.length} tables`);
  }

  const hash = createHash('sha256');
  hash.update(database.dialect);
  for (const ref of tables) {
    const schema = await introspectable.describe(ref);
    const result = await database.queryable.execute(sql(`SELECT * FROM ${ref.name} ORDER BY id`));
    hash.update(JSON.stringify({
      ref,
      columns: columnsOf(schema),
      resultColumns: result.columns.map((column) => column.name),
      rows: result.rows.map((row) => row.map(cell)),
    }));
  }
  return hash.digest('hex');
};
