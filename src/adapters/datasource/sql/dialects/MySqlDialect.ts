/**
 * MySqlDialect — MySQL/MariaDB-specific SQL. Its differences from the other two
 * dialects again exercise the Strategy abstraction:
 *   - identifiers are quoted with backticks (`x`), not double quotes
 *   - placeholders are `?` (like SQLite, unlike Postgres' $n)
 *   - introspection scopes to DATABASE() and reads COLUMN_KEY = 'PRI' for the
 *     primary key (no constraint join needed)
 * SqlDataSource and the shared whereBuilder are reused unchanged. (Strategy/OCP)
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

/** Quote an identifier with backticks, escaping embedded backticks. */
const quoteIdent = (name: string): string => `\`${name.replace(/`/g, '``')}\``;

/** Object kinds MySQL can draft a standalone DROP for → their DROP keyword.
 *  MySQL has no standalone user types; other kinds yield no draft (null). */
const DROP_KEYWORD: Partial<Record<ObjectKind, string>> = {
  table: 'TABLE',
  view: 'VIEW',
};

/** Pull the label list out of a MySQL `enum('a','b','c')` column_type. Labels
 *  are single-quoted with `''` escaping a literal quote; commas inside a label
 *  are handled because we match quoted spans, not split on commas. */
const parseEnumValues = (columnType: string): string[] => {
  const out: string[] = [];
  const re = /'((?:[^']|'')*)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(columnType)) !== null) out.push(m[1]!.replace(/''/g, "'"));
  return out;
};

/** MySQL uses positional `?` placeholders. */
const ph = (): string => '?';

/** Schema(database)-qualified, quoted object name. */
const qualify = (ref: ObjectRef): string =>
  ref.namespace
    ? `${quoteIdent(ref.namespace)}.${quoteIdent(ref.name)}`
    : quoteIdent(ref.name);

/** MySQL LIKE coerces non-text operands and the default *_ci collations
 *  already match case-insensitively. */
const contains = (column: string, ph: string): string => `${column} LIKE ${ph}`;

const col = (raw: RawResult, name: string): number =>
  raw.columns.findIndex((c) => c.toLowerCase() === name.toLowerCase());

export class MySqlDialect implements Dialect {
  readonly id = 'mysql';
  readonly qualify = qualify;
  readonly completionKeywords = [
    'AUTO_INCREMENT', 'SHOW', 'DESCRIBE', 'REPLACE', 'DUPLICATE', 'UNSIGNED',
  ];

  listObjectsQuery(): Query {
    // Uniform (ns, name, kind) across the current database's catalogs. Indexes
    // are omitted: MySQL index names are per-table (PRIMARY repeats), so a flat
    // by-name list would be ambiguous — they belong under their table, later.
    return sql(
      `SELECT table_schema AS ns, table_name AS name,
              CASE table_type WHEN 'VIEW' THEN 'view' ELSE 'table' END AS kind
         FROM information_schema.tables
        WHERE table_schema = DATABASE()
       UNION ALL
       SELECT trigger_schema, trigger_name, 'trigger'
         FROM information_schema.triggers
        WHERE trigger_schema = DATABASE()
       UNION ALL
       SELECT routine_schema, routine_name, 'procedure'
         FROM information_schema.routines
        WHERE routine_schema = DATABASE()
       ORDER BY kind, name`,
    );
  }

  parseObjects(raw: RawResult): ObjectRef[] {
    const iNs = col(raw, 'ns');
    const iName = col(raw, 'name');
    const iKind = col(raw, 'kind');
    return raw.rows.map((r) => ({
      namespace: String(r[iNs]),
      name: String(r[iName]),
      kind: String(r[iKind]) as ObjectKind,
    }));
  }

  describeQuery(ref: ObjectRef): Query {
    return sql(
      // column_type carries the ENUM(...) value list; data_type is only 'enum'.
      `SELECT column_name, data_type, column_type, character_maximum_length,
              is_nullable, column_key,
              column_default, extra, generation_expression
       FROM information_schema.columns
       WHERE table_schema = DATABASE() AND table_name = ?
       ORDER BY ordinal_position`,
      [ref.name],
    );
  }

  parseColumns(raw: RawResult): ColumnDef[] {
    const iName = col(raw, 'column_name');
    const iType = col(raw, 'data_type');
    const iColType = col(raw, 'column_type');
    const iMaxLength = col(raw, 'character_maximum_length');
    const iNullable = col(raw, 'is_nullable');
    const iKey = col(raw, 'column_key');
    const iDefault = col(raw, 'column_default');
    const iExtra = col(raw, 'extra');
    const iGeneration = col(raw, 'generation_expression');
    return raw.rows.map((r) => {
      const dataType = String(r[iType] ?? '');
      const enumValues =
        dataType === 'enum' && iColType >= 0
          ? parseEnumValues(String(r[iColType] ?? ''))
          : undefined;
      const jsonKind = this.jsonKindOfType(dataType);
      // MySQL has no boolean type — BOOLEAN declares tinyint(1), and that
      // display width (kept by MySQL 8 solely for this convention) is the only
      // trace of the intent; data_type alone says just 'tinyint'.
      const isBool =
        iColType >= 0 && String(r[iColType] ?? '').startsWith('tinyint(1)');
      const nullable = r[iNullable] === 'YES';
      const extra = iExtra >= 0 ? String(r[iExtra] ?? '') : '';
      const generationExpression = iGeneration >= 0
        ? String(r[iGeneration] ?? '')
        : '';
      const hasDefault = iDefault >= 0 && r[iDefault] != null;
      const defaultExpression = hasDefault ? String(r[iDefault]) : '';
      const insertBehavior: InsertBehavior = generationExpression
        ? { kind: 'generated', expression: generationExpression }
        : /auto_increment/i.test(extra)
          ? { kind: 'default', expression: 'AUTO_INCREMENT' }
          : hasDefault
            ? { kind: 'default', expression: defaultExpression }
            : nullable
              ? { kind: 'nullable' }
              : { kind: 'required' };
      const isPrimaryKey = r[iKey] === 'PRI';
      const idGeneration = isPrimaryKey
        ? idGenerationForSqlType(dataType, iMaxLength >= 0 ? r[iMaxLength] : undefined)
        : undefined;
      return {
        name: String(r[iName]),
        dataType,
        nullable,
        isPrimaryKey,
        insertBehavior,
        ...(idGeneration ? { idGeneration } : {}),
        ...(enumValues && enumValues.length > 0 ? { enumValues } : {}),
        ...(jsonKind ? { jsonKind } : {}),
        ...(isBool ? { valueKind: 'boolean' as const } : {}),
      };
    });
  }

  relationsQuery(): Query {
    // KEY_COLUMN_USAGE reports one row per key COLUMN; ORDINAL_POSITION is what
    // keeps a composite key's pairing intact once parseRelations regroups them.
    return sql(
      `SELECT table_schema, table_name, constraint_name,
              referenced_table_schema, referenced_table_name,
              column_name, referenced_column_name
         FROM information_schema.key_column_usage
        WHERE table_schema = DATABASE()
          AND referenced_table_name IS NOT NULL
        ORDER BY table_name, constraint_name, ordinal_position`,
    );
  }

  parseRelations(raw: RawResult): Relation[] {
    const iSchema = col(raw, 'table_schema');
    const iTable = col(raw, 'table_name');
    const iName = col(raw, 'constraint_name');
    const iRefSchema = col(raw, 'referenced_table_schema');
    const iRefTable = col(raw, 'referenced_table_name');
    const iColumn = col(raw, 'column_name');
    const iRefColumn = col(raw, 'referenced_column_name');

    type Draft = {
      from: ObjectRef;
      to: ObjectRef;
      columns: string[];
      refColumns: string[];
    };
    const byConstraint = new Map<string, Draft>();
    for (const r of raw.rows) {
      const key = `${String(r[iSchema])}.${String(r[iTable])}.${String(r[iName])}`;
      const found = byConstraint.get(key);
      if (found) {
        // Rows arrive in ORDINAL_POSITION order, so appending preserves pairing.
        found.columns.push(String(r[iColumn]));
        found.refColumns.push(String(r[iRefColumn]));
        continue;
      }
      byConstraint.set(key, {
        from: {
          namespace: String(r[iSchema]),
          name: String(r[iTable]),
          kind: 'table',
        },
        columns: [String(r[iColumn])],
        to: {
          namespace: String(r[iRefSchema]),
          name: String(r[iRefTable]),
          kind: 'table',
        },
        refColumns: [String(r[iRefColumn])],
      });
    }
    return [...byConstraint.values()];
  }

  jsonKindOfType(dataType: string): JsonKind | undefined {
    // MySQL json is stored in a normalized binary form — reformat-safe.
    return dataType === 'json' ? 'canonical' : undefined;
  }

  temporalKindOfType(dataType: string) {
    switch (dataType.trim().toLowerCase()) {
      case 'timestamp':
        return 'instant' as const;
      case 'datetime':
        return 'localDateTime' as const;
      case 'date':
      case 'newdate':
        return 'date' as const;
      case 'time':
        return 'time' as const;
      default:
        return undefined;
    }
  }

  sourceQuery(ref: ObjectRef): Query {
    // information_schema (parameterizable) rather than SHOW CREATE (which can't
    // bind an identifier) for the definition text of each source-bearing kind.
    switch (ref.kind) {
      case 'trigger':
        return sql(
          `SELECT CONCAT(action_timing, ' ', event_manipulation, ' ON ',
                         event_object_table, '\n', action_statement)
             FROM information_schema.triggers
            WHERE trigger_schema = DATABASE() AND trigger_name = ?`,
          [ref.name],
        );
      case 'procedure':
        return sql(
          `SELECT routine_definition FROM information_schema.routines
            WHERE routine_schema = DATABASE() AND routine_name = ?`,
          [ref.name],
        );
      default: // view
        return sql(
          `SELECT view_definition FROM information_schema.views
            WHERE table_schema = DATABASE() AND table_name = ?`,
          [ref.name],
        );
    }
  }

  browseQuery(ref: ObjectRef, spec: BrowseSpec): Query {
    const where = buildWhere(spec.filter, quoteIdent, ph, contains);
    return sql(
      `SELECT * FROM ${qualify(ref)}${where.clause}${buildOrderBy(spec.sort, spec.stableKey, quoteIdent)} LIMIT ? OFFSET ?`,
      [...where.params, spec.page.limit, spec.page.offset],
    );
  }

  countQuery(ref: ObjectRef, filter?: Filter | null): Query {
    const where = buildWhere(filter, quoteIdent, ph, contains);
    return sql(
      `SELECT count(*) AS n FROM ${qualify(ref)}${where.clause}`,
      where.params,
    );
  }

  dropQuery(ref: ObjectRef): Query | null {
    const keyword = DROP_KEYWORD[ref.kind];
    return keyword ? sql(`DROP ${keyword} ${qualify(ref)};`) : null;
  }

  // MySQL parses CASCADE on DROP TABLE but ignores it (the fix is dropping the
  // referencing FK first), so there is no safe one-key escalation to offer.
  cascadeDrop(): CascadeDrop | null {
    return null;
  }

  // FK refusals (ER_ROW_IS_REFERENCED) aren't classified yet — the raw driver
  // message shows, and it already names the constraint and referencing table.
  explainWriteError(): WriteRefusal | null {
    return null;
  }

  insertQuery(ref: ObjectRef, row: RowPatch): Query {
    const dml = buildInsert(qualify(ref), row, quoteIdent, ph, '() VALUES ()');
    return sql(dml.text, dml.params);
  }

  updateQuery(ref: ObjectRef, key: RowKey, patch: RowPatch): Query {
    const dml = buildUpdate(qualify(ref), patch, key, quoteIdent, ph);
    return sql(dml.text, dml.params);
  }

  deleteQuery(ref: ObjectRef, key: RowKey): Query {
    const dml = buildDelete(qualify(ref), key, quoteIdent, ph);
    return sql(dml.text, dml.params);
  }
}
