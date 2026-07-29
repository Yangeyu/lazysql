/**
 * SqliteDialect — every SQLite-specific SQL string lives here and nowhere else.
 * It uses table-valued pragma functions (`pragma_table_info(?)`) so even schema
 * introspection binds parameters instead of interpolating. Identifiers (which
 * can't be bound) are quoted via `quoteIdent`. (docs/ARCHITECTURE.md §4.3)
 */

import type { Dialect } from '../Dialect.ts';
import type {
  Query,
  BrowseSpec,
  Filter,
} from '../../../../domain/query/Query.ts';
import { sql } from '../../../../domain/query/Query.ts';
import type {
  ObjectRef,
  ColumnDef,
  ObjectKind,
  JsonKind,
} from '../../../../domain/datasource/schema.ts';
import type { RowKey, RowPatch } from '../../../../domain/datasource/edit.ts';
import type { CascadeDrop, WriteRefusal } from '../../../../domain/datasource/DataSource.ts';
import type { RawResult } from '../Driver.ts';
import { buildWhere, buildOrderBy } from '../whereBuilder.ts';
import { buildInsert, buildUpdate, buildDelete } from '../dml.ts';

/** Quote a SQL identifier, escaping embedded double-quotes. */
const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/** Object kinds SQLite can draft a standalone DROP for → their DROP keyword.
 *  SQLite has no standalone user types; other kinds yield no draft (null). */
const DROP_KEYWORD: Partial<Record<ObjectKind, string>> = {
  table: 'TABLE',
  view: 'VIEW',
};

/** SQLite uses positional `?` placeholders. */
const ph = (): string => '?';

/** SQLite LIKE coerces non-text operands and matches ASCII case-insensitively. */
const contains = (column: string, ph: string): string => `${column} LIKE ${ph}`;

/** Index of a column in a raw result, by name (case-insensitive). */
const col = (raw: RawResult, name: string): number =>
  raw.columns.findIndex((c) => c.toLowerCase() === name.toLowerCase());

export class SqliteDialect implements Dialect {
  readonly id = 'sqlite';

  listObjectsQuery(): Query {
    // sqlite_master already carries every object kind in one table; `sql IS NULL`
    // drops the auto-indexes SQLite creates for UNIQUE/PK (noise, not user objects).
    return sql(
      `SELECT name, type FROM sqlite_master
       WHERE type IN ('table','view','index','trigger')
         AND name NOT LIKE 'sqlite_%'
         AND (type <> 'index' OR sql IS NOT NULL)
       ORDER BY type, name`,
    );
  }

  parseObjects(raw: RawResult): ObjectRef[] {
    const iName = col(raw, 'name');
    const iType = col(raw, 'type');
    // sqlite_master's `type` is already one of our ObjectKinds.
    return raw.rows.map((r) => ({
      name: String(r[iName]),
      kind: String(r[iType]) as ObjectKind,
    }));
  }

  describeQuery(ref: ObjectRef): Query {
    return sql(
      `SELECT name, type, "notnull", pk FROM pragma_table_info(?)`,
      [ref.name],
    );
  }

  parseColumns(raw: RawResult): ColumnDef[] {
    const iName = col(raw, 'name');
    const iType = col(raw, 'type');
    const iNotNull = col(raw, 'notnull');
    const iPk = col(raw, 'pk');
    return raw.rows.map((r) => {
      const dataType = String(r[iType] ?? '');
      const jsonKind = this.jsonKindOfType(dataType);
      // Declared BOOLEAN is only a convention (NUMERIC affinity storing 0/1),
      // but it is the author's intent — honor it so edits bind 1/0, not text.
      const isBool = /^bool(ean)?$/i.test(dataType);
      return {
        name: String(r[iName]),
        dataType,
        nullable: Number(r[iNotNull]) === 0,
        isPrimaryKey: Number(r[iPk]) > 0,
        ...(jsonKind ? { jsonKind } : {}),
        ...(isBool ? { valueKind: 'boolean' as const } : {}),
      };
    });
  }

  jsonKindOfType(dataType: string): JsonKind | undefined {
    // SQLite's declared type is only an affinity — the column stores whatever
    // text was inserted, so a declared JSON column is 'verbatim' (consumers
    // must parse-validate, never trust or reformat the text).
    return /^jsonb?$/i.test(dataType) ? 'verbatim' : undefined;
  }

  sourceQuery(ref: ObjectRef): Query {
    // sqlite_master.sql holds the verbatim CREATE for views/indexes/triggers.
    return sql(`SELECT sql FROM sqlite_master WHERE name = ?`, [ref.name]);
  }

  browseQuery(ref: ObjectRef, spec: BrowseSpec): Query {
    const where = buildWhere(spec.filter, quoteIdent, ph, contains);
    return sql(
      `SELECT * FROM ${quoteIdent(ref.name)}${where.clause}${buildOrderBy(spec.sort, spec.stableKey, quoteIdent)} LIMIT ? OFFSET ?`,
      [...where.params, spec.page.limit, spec.page.offset],
    );
  }

  countQuery(ref: ObjectRef, filter?: Filter | null): Query {
    const where = buildWhere(filter, quoteIdent, ph, contains);
    return sql(
      `SELECT COUNT(*) AS n FROM ${quoteIdent(ref.name)}${where.clause}`,
      where.params,
    );
  }

  dropQuery(ref: ObjectRef): Query | null {
    const keyword = DROP_KEYWORD[ref.kind];
    return keyword ? sql(`DROP ${keyword} ${quoteIdent(ref.name)};`) : null;
  }

  // SQLite does not enforce cross-object dependencies on DROP, so the "dependents
  // exist" failure never arises and there is nothing to escalate.
  cascadeDrop(): CascadeDrop | null {
    return null;
  }

  // SQLite's FK error ("FOREIGN KEY constraint failed") names neither the
  // constraint nor the table — there are no facts to structure.
  explainWriteError(): WriteRefusal | null {
    return null;
  }

  insertQuery(ref: ObjectRef, row: RowPatch): Query {
    const dml = buildInsert(quoteIdent(ref.name), row, quoteIdent, ph);
    return sql(dml.text, dml.params);
  }

  updateQuery(ref: ObjectRef, key: RowKey, patch: RowPatch): Query {
    const dml = buildUpdate(quoteIdent(ref.name), patch, key, quoteIdent, ph);
    return sql(dml.text, dml.params);
  }

  deleteQuery(ref: ObjectRef, key: RowKey): Query {
    const dml = buildDelete(quoteIdent(ref.name), key, quoteIdent, ph);
    return sql(dml.text, dml.params);
  }
}
