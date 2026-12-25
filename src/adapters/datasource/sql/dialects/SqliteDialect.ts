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
  InsertBehavior,
  Relation,
} from '../../../../domain/datasource/schema.ts';
import type { RowKey, RowPatch } from '../../../../domain/datasource/edit.ts';
import type { CascadeDrop, WriteRefusal } from '../../../../domain/datasource/DataSource.ts';
import type { RawResult } from '../Driver.ts';
import { buildWhere, buildOrderBy } from '../whereBuilder.ts';
import { buildInsert, buildUpdate, buildDelete } from '../dml.ts';
import { idGenerationForSqlType } from '../idGeneration.ts';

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
  readonly completionKeywords = [
    'PRAGMA', 'GLOB', 'WITHOUT', 'ROWID', 'AUTOINCREMENT', 'REPLACE',
  ];

  qualify(ref: ObjectRef): string {
    return quoteIdent(ref.name);
  }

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
      `SELECT x.name, x.type, x."notnull", x.pk, x.dflt_value, x.hidden,
              EXISTS(
                SELECT 1 FROM sqlite_master m
                 WHERE m.name = ? AND upper(m.sql) LIKE '%WITHOUT ROWID%'
              ) AS without_rowid
         FROM pragma_table_xinfo(?) x`,
      [ref.name, ref.name],
    );
  }

  parseColumns(raw: RawResult): ColumnDef[] {
    const iName = col(raw, 'name');
    const iType = col(raw, 'type');
    const iNotNull = col(raw, 'notnull');
    const iPk = col(raw, 'pk');
    const iDefault = col(raw, 'dflt_value');
    const iHidden = col(raw, 'hidden');
    const iWithoutRowid = col(raw, 'without_rowid');
    const primaryKeyColumns = raw.rows.filter((r) => Number(r[iPk]) > 0).length;
    return raw.rows.map((r) => {
      const dataType = String(r[iType] ?? '');
      const jsonKind = this.jsonKindOfType(dataType);
      // Declared BOOLEAN is only a convention (NUMERIC affinity storing 0/1),
      // but it is the author's intent — honor it so edits bind 1/0, not text.
      const isBool = /^bool(ean)?$/i.test(dataType);
      const nullable = Number(r[iNotNull]) === 0;
      const isGenerated = iHidden >= 0 && Number(r[iHidden]) > 0;
      const isRowidAlias =
        primaryKeyColumns === 1 &&
        Number(r[iPk]) > 0 &&
        dataType.toUpperCase() === 'INTEGER' &&
        !(iWithoutRowid >= 0 && Number(r[iWithoutRowid]) > 0);
      const hasDefault = iDefault >= 0 && r[iDefault] != null;
      const insertBehavior: InsertBehavior = isGenerated
        ? { kind: 'generated' }
        : isRowidAlias
          ? { kind: 'default', expression: 'rowid' }
          : hasDefault
            ? { kind: 'default', expression: String(r[iDefault]) }
            : nullable
              ? { kind: 'nullable' }
              : { kind: 'required' };
      const isPrimaryKey = Number(r[iPk]) > 0;
      const idGeneration = isPrimaryKey
        ? idGenerationForSqlType(dataType)
        : undefined;
      return {
        name: String(r[iName]),
        dataType,
        nullable,
        isPrimaryKey,
        insertBehavior,
        ...(idGeneration ? { idGeneration } : {}),
        ...(jsonKind ? { jsonKind } : {}),
        ...(isBool ? { valueKind: 'boolean' as const } : {}),
      };
    });
  }

  relationsQuery(): Query {
    // `REFERENCES parent` without a column list is legal and leaves pragma's
    // "to" NULL — it means the parent's primary key, so resolve it from
    // table_info (pk is 1-based in key order, matching the pragma's seq).
    return sql(
      `SELECT m.name AS from_table, f.id AS key_id, f."table" AS to_table,
              f."from" AS from_column,
              COALESCE(f."to", (SELECT p.name FROM pragma_table_info(f."table") p
                                 WHERE p.pk = f.seq + 1)) AS to_column
         FROM sqlite_master m
         JOIN pragma_foreign_key_list(m.name) f
        WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%'
        ORDER BY m.name, f.id, f.seq`,
    );
  }

  parseRelations(raw: RawResult): Relation[] {
    const iFrom = col(raw, 'from_table');
    const iKeyId = col(raw, 'key_id');
    const iTo = col(raw, 'to_table');
    const iFromCol = col(raw, 'from_column');
    const iToCol = col(raw, 'to_column');
    type Draft = {
      from: ObjectRef;
      to: ObjectRef;
      columns: string[];
      refColumns: string[];
    };
    // One row per key column, ordered by (table, constraint id, seq) — the same
    // regrouping MySQL needs, for the same reason. The pragma's `id` is what
    // separates them: two keys from one table to the SAME parent share every
    // other field, and grouping without it fuses them into a composite key that
    // was never declared.
    const drafts = new Map<string, Draft>();
    for (const r of raw.rows) {
      const from = String(r[iFrom]);
      const to = String(r[iTo]);
      const key = `${from}.${String(r[iKeyId])}`;
      const found = drafts.get(key);
      if (found) {
        found.columns.push(String(r[iFromCol]));
        found.refColumns.push(String(r[iToCol]));
        continue;
      }
      drafts.set(key, {
        from: { name: from, kind: 'table' },
        to: { name: to, kind: 'table' },
        columns: [String(r[iFromCol])],
        refColumns: [String(r[iToCol])],
      });
    }
    return [...drafts.values()];
  }

  jsonKindOfType(dataType: string): JsonKind | undefined {
    // SQLite's declared type is only an affinity — the column stores whatever
    // text was inserted, so a declared JSON column is 'verbatim' (consumers
    // must parse-validate, never trust or reformat the text).
    return /^jsonb?$/i.test(dataType) ? 'verbatim' : undefined;
  }

  temporalKindOfType(dataType: string) {
    const type = dataType.trim().toLowerCase();
    if (/timestamp\s+with\s+time\s+zone|timestamptz/.test(type)) return 'instant' as const;
    if (/datetime|timestamp/.test(type)) return 'localDateTime' as const;
    if (/^date(?:\b|\()/.test(type)) return 'date' as const;
    if (/^time(?:\b|\()/.test(type)) return 'time' as const;
    return undefined;
  }

  sourceQuery(ref: ObjectRef): Query {
    // sqlite_master.sql holds the verbatim CREATE for views/indexes/triggers.
    return sql(`SELECT sql FROM sqlite_master WHERE name = ?`, [ref.name]);
  }

  browseQuery(ref: ObjectRef, spec: BrowseSpec): Query {
    const where = buildWhere(spec.filter, quoteIdent, ph, contains);
    return sql(
      `SELECT * FROM ${this.qualify(ref)}${where.clause}${buildOrderBy(spec.sort, spec.stableKey, quoteIdent)} LIMIT ? OFFSET ?`,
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
    const dml = buildInsert(quoteIdent(ref.name), row, quoteIdent, ph, 'DEFAULT VALUES');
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
