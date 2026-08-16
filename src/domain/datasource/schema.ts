/**
 * Schema domain model — deliberately generic so it can describe a SQL table,
 * a Mongo collection, or a Redis keyspace. Notions only some sources declare
 * (foreign keys, check constraints) live behind optional capabilities rather
 * than as fields every object must carry.
 */

/**
 * Kind of schema object, kept open for non-relational sources. The relational
 * kinds beyond table/view (index, trigger, sequence, procedure) are recognised
 * by the navigation tree now; adapters start populating them as their
 * introspection grows, at which point the matching category lights up with no
 * UI change (the tree groups purely by kind).
 */
export type ObjectKind =
  | 'table'
  | 'view'
  | 'index'
  | 'trigger'
  | 'sequence'
  | 'procedure'
  | 'enum'
  | 'collection'
  | 'keyspace';

/**
 * A stable reference to a browsable object. `namespace` maps to a SQL schema
 * (e.g. "public"), a Mongo database, or a Redis logical grouping.
 */
export interface ObjectRef {
  readonly namespace?: string;
  readonly name: string;
  readonly kind: ObjectKind;
}

export const objectRefKey = (ref: ObjectRef): string =>
  ref.namespace ? `${ref.namespace}.${ref.name}` : ref.name;

/** How a declared-JSON column's text relates to its stored value — see
 *  `ColumnDef.jsonKind`. */
export type JsonKind = 'canonical' | 'verbatim';

/** What a SQL engine does when an INSERT omits this column. Adapters declare
 * the fact; consumers must not infer generated/default behaviour from a primary
 * key name or data type. `generated` also means ordinary INSERT values are not
 * accepted for the column. */
export type InsertBehavior =
  | { readonly kind: 'required' }
  | { readonly kind: 'nullable' }
  | { readonly kind: 'default'; readonly expression?: string }
  | { readonly kind: 'generated'; readonly expression?: string };

/** A source-declared format the program can use for an application-owned ID.
 * This describes the value constraint only; `insertValueSources` still decides
 * ownership from the whole table's PK, defaults, and declared relations. */
export type IdGenerationConstraint =
  | { readonly kind: 'uuid' }
  | {
      readonly kind: 'randomText';
      readonly length: number;
      readonly alphabet: string;
    };

export interface ColumnDef {
  readonly name: string;
  /** Source-declared type, verbatim (e.g. "INTEGER", "varchar(255)"). */
  readonly dataType: string;
  readonly nullable: boolean;
  readonly isPrimaryKey: boolean;
  /** INSERT omission semantics when the source can declare them. Schemaless
   * sources may omit the field; `insertBehaviorOf` then gives the conservative
   * nullable/required fallback. */
  readonly insertBehavior?: InsertBehavior;
  /** How to create a value accepted by this field when it is the table's
   * application-owned ID. Absent means the adapter cannot safely declare a
   * format; consumers must fail closed rather than ask for a raw ID. */
  readonly idGeneration?: IdGenerationConstraint;
  /** Allowed values when the column's type is an enum, in declared order —
   *  present only for enum-typed columns (Postgres enum resolved via its type,
   *  MySQL `ENUM(...)`). Absent otherwise, so the structure view can show what
   *  the column may hold without a second lookup. */
  readonly enumValues?: readonly string[];
  /** Present when the column's DECLARED type is JSON — the value is a JSON
   *  document, not text that happens to look like one (JSON export nests such
   *  cells). The kind says how the store treats the TEXT: 'canonical' — JSON is
   *  normalized on write (Postgres `jsonb`, MySQL `json`), so reformatting can
   *  NOT change the stored value and editors may pretty-print freely;
   *  'verbatim' — text layout is data (Postgres `json`, SQLite declared JSON)
   *  and must be kept as-is. Absent → not a JSON column. Declared by the
   *  adapter, which owns this knowledge. */
  readonly jsonKind?: JsonKind;
  /** The declared type normalized to a source-agnostic semantic kind, when an
   *  editor must bind values of that kind rather than text (a boolean column
   *  rejects — or silently mangles — the WORDS "true"/"false"). Declared by the
   *  adapter, which owns the engine's type vocabulary (Postgres `boolean`,
   *  MySQL `tinyint(1)`, SQLite declared `BOOLEAN`). Absent → no kind the
   *  editor needs; consumers fall back on the value they are editing. */
  readonly valueKind?: 'boolean';
}

/** The conservative INSERT behaviour for sources that do not declare one.
 * Nullability is the only portable fact available in that case. */
export const insertBehaviorOf = (column: ColumnDef): InsertBehavior =>
  column.insertBehavior ??
  (column.nullable ? { kind: 'nullable' } : { kind: 'required' });

/**
 * One facet of an object's structure, rendered as its own section. An object is
 * genuinely multi-faceted — a view has BOTH a column schema and a defining
 * source — so detail is a list of these, not a single shape. Rendered by `kind`
 * (the same Strategy as `ResultSet.shape`), never by database type, so the view
 * stays decoupled from any adapter. New facets (sequence properties, real table
 * DDL) arrive as new union arms with no reshape. (OCP)
 */
export type DetailSection =
  | { readonly kind: 'columns'; readonly columns: ColumnDef[] }
  | { readonly kind: 'source'; readonly text: string };

export interface ObjectSchema {
  readonly ref: ObjectRef;
  /** The object's detail sections, in render order. Non-empty by construction
   *  (every describable object exposes at least one facet). */
  readonly detail: readonly DetailSection[];
}

/**
 * Which detail sections an object kind exposes, in render order — an
 * engine-neutral rule the adapters fill: a view has both its columns and its
 * defining source, an index only its source, a table just its columns.
 */
export const sectionsFor = (
  kind: ObjectKind,
): ReadonlyArray<DetailSection['kind']> =>
  kind === 'view'
    ? ['columns', 'source']
    : kind === 'table' || kind === 'collection' || kind === 'keyspace'
      ? ['columns']
      : ['source']; // index, trigger, sequence, procedure, enum

/** The columns of an object's `columns` section, or [] when it has none (an
 *  index/trigger/… exposes only source). Also the test for "has rows to browse". */
export const columnsOf = (schema: ObjectSchema): ColumnDef[] => {
  for (const s of schema.detail) if (s.kind === 'columns') return s.columns;
  return [];
};

/** A point-in-time snapshot of everything the UI/sidebar needs to render. */
export interface SchemaSnapshot {
  readonly objects: ObjectRef[];
}

/**
 * One declared foreign key: `columns` of `from` reference `refColumns` of `to`,
 * paired by position (a composite key carries several of each, in key order).
 *
 * Only DECLARED keys — a column merely named `user_id` is not a relation here.
 * That is the point: an inferred edge cannot be told from a coincidence, and
 * both consumers (the structure view, the NL→SQL context) would rather show and
 * traverse nothing than something invented.
 */
export interface Relation {
  readonly from: ObjectRef;
  readonly columns: readonly string[];
  readonly to: ObjectRef;
  readonly refColumns: readonly string[];
}
