/**
 * The DataSource port — the central abstraction of lazysql.
 *
 * `DataSource` is the minimal common surface every source implements. Richer
 * behaviour is split into segregated capability interfaces (ISP): a source
 * implements only what it can do and advertises it via `capabilities()`.
 * The application/presentation layers depend on these interfaces, never on a
 * concrete adapter (DIP). See docs/ARCHITECTURE.md §4 and docs/adr/0002.
 */

import type { CapabilitySet } from './capabilities.ts';
import type { ValueReference, ValueContent } from './value.ts';
import type { ResultSet, ColumnMeta, Row } from './ResultSet.ts';
import type {
  SchemaSnapshot,
  ObjectRef,
  ObjectSchema,
  ColumnDef,
  Relation,
} from './schema.ts';
import type { RowKey, RowPatch, EditResult } from './edit.ts';
import type { Query, BrowseSpec, Filter } from '../query/Query.ts';
import type { Result } from '../../shared/Result.ts';
import type { ConnectionError, DataSourceError } from '../errors/errors.ts';

export type SourceId = string;

/** Minimal base surface — lifecycle + capability discovery. */
export interface DataSource {
  readonly id: SourceId;
  connect(): Promise<Result<void, ConnectionError>>;
  disconnect(): Promise<void>;
  ping(): Promise<boolean>;
  capabilities(): CapabilitySet;
}

// ── Segregated capability interfaces ──────────────────────────────────────

/** Adapt a referenced value into content the ordinary inspectors can display. */
export interface ValueReadable {
  readValue(reference: ValueReference, signal?: AbortSignal): Promise<ValueContent>;
}

/** Execute a raw query/command and return a unified ResultSet. */
export interface Queryable {
  execute(query: Query, signal?: AbortSignal): Promise<ResultSet>;
}

/** Dialect-specific keywords and identifiers for the SQL editor. */
export interface SqlVocabulary {
  completionKeywords(): readonly string[];
  /** A fully quoted relation name, including its namespace where applicable. */
  qualify(ref: ObjectRef): string;
}

/** Enumerate the source's browsable objects and their columns. */
export interface SchemaIntrospectable {
  introspect(): Promise<SchemaSnapshot>;
  describe(ref: ObjectRef): Promise<ObjectSchema>;
}

/**
 * Describe MANY objects in one round trip. `describe` is per-object — right for
 * the DDL tab, which asks about one table at a time, but an N+1 for the SQL
 * editor's completion catalog, which needs every table before it can help.
 * (Measured on a 168-table Postgres schema: 10.4s looping `describe` versus
 * 0.2s batched.)
 *
 * Optional (ISP): a source that cannot batch simply omits it and callers loop
 * `describe` instead. So this is a SPEED capability, never a correctness one —
 * both paths must yield identical `ColumnDef`s, which the shared contract suite
 * asserts.
 */
export interface BulkIntrospectable {
  /** Columns per object, keyed by `objectRefKey(ref)`. An object the source
   *  cannot describe is absent from the map rather than throwing, so one
   *  unreadable table never costs the whole catalog. */
  describeAll(
    refs: readonly ObjectRef[],
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, readonly ColumnDef[]>>;
}

/**
 * The source's declared foreign keys, whole-source in one round trip.
 *
 * Optional (ISP): a document or key-value store declares no such thing, and a
 * SQL engine may be reached through a role that cannot read its catalog. Every
 * consumer therefore treats an absent capability as "no edges known" and must
 * still work — the structure view omits the section, the NL→SQL context falls
 * back to its layout-agnostic ordering.
 *
 * Whole-source rather than per-object because both consumers need the graph,
 * not one node's edges: a per-table call would be the same N+1 that
 * `BulkIntrospectable` exists to remove.
 */
export interface RelationIntrospectable {
  relations(signal?: AbortSignal): Promise<readonly Relation[]>;
}

/**
 * Read a paginated window of an object's rows — the source-agnostic browse
 * path. SQL adapters implement it via their Dialect's pagination; Mongo via
 * find().skip().limit(). The use case calls this and never builds a query.
 */
export interface Browsable {
  browse(
    ref: ObjectRef,
    spec: BrowseSpec,
    signal?: AbortSignal,
  ): Promise<ResultSet>;
  /** Exact total row count under the same optional filter, for paging UI. */
  count(
    ref: ObjectRef,
    filter?: Filter | null,
    signal?: AbortSignal,
  ): Promise<number>;
}

/**
 * Render a browse operation as human-readable source text — DISPLAY ONLY, never
 * executed. SQL adapters return the value-inlined `SELECT … LIMIT …` they would
 * run, so the UI can echo "what produced this view". Optional (ISP): a source
 * with no meaningful textual form simply doesn't implement it. A future Mongo/
 * Redis browse can render its own native query here without touching callers.
 */
export interface BrowsePreviewable {
  previewBrowse(ref: ObjectRef, spec: BrowseSpec): string;
}

/**
 * Render a row edit as the exact statement the adapter would run (value-inlined,
 * DISPLAY ONLY — the write itself always goes through RowEditable's bound
 * parameters). Echoed in the y/n confirm so what the user approves can never
 * drift from what runs. Optional (ISP), like BrowsePreviewable.
 */
export interface EditPreviewable {
  previewInsert(ref: ObjectRef, row: RowPatch): string;
  previewUpdate(ref: ObjectRef, key: RowKey, patch: RowPatch): string;
  previewDelete(ref: ObjectRef, key: RowKey): string;
}

/**
 * Render a catalog operation as a runnable, correctly-quoted statement — DISPLAY
 * draft, never executed by the adapter. The UI fills the editor with it for the
 * user to review and run. SQL adapters quote/qualify identifiers via their
 * dialect, so a reserved-word object name (e.g. `window`) drops cleanly.
 */
/** A DROP that failed for dependents can be retried with CASCADE: the retry
 *  statement plus the dependent objects it will also drop, named for the prompt
 *  (e.g. `view orders_summary`) so the user sees what CASCADE removes. The list
 *  is best-effort — empty when the driver gives no detail. */
export interface CascadeDrop {
  readonly sql: string;
  readonly dependents: readonly string[];
}

export interface DdlScriptable {
  /** A quoted, schema-qualified DROP for `ref`, or null when this source can't
   *  render a correct one for the object's kind (e.g. a dialect that has no
   *  standalone drop for an index/sequence). Callers gate on null rather than
   *  keeping their own list of droppable kinds — the source is the authority. */
  dropStatement(ref: ObjectRef): string | null;

  /** Given a DROP that failed, the CASCADE retry (and the objects it will also
   *  drop) — but only when `error` is precisely "can't drop, dependents exist".
   *  null when the failure is unrelated or this source has no CASCADE semantics,
   *  so the UI offers the (destructive) escalation strictly on the matching error. */
  cascadeRetry(dropSql: string, error: DataSourceError): CascadeDrop | null;
}

/** Row/document level writes. Every method targets a single row via its key. */
export interface RowEditable {
  insert(ref: ObjectRef, row: RowPatch): Promise<EditResult>;
  update(ref: ObjectRef, key: RowKey, patch: RowPatch): Promise<EditResult>;
  delete(ref: ObjectRef, key: RowKey): Promise<EditResult>;
}

/** A refused row write, explained: the target row is still referenced by rows
 *  in another table (a restricting foreign key), so deleting or re-keying it
 *  fails until those rows are dealt with. Fields are best-effort parses of the
 *  driver error — absent when it doesn't name them. */
export interface WriteRefusal {
  readonly kind: 'stillReferenced';
  /** The table holding the referencing rows. */
  readonly table?: string;
  /** The referenced key as the driver prints it, e.g. `(id)=(42)`. */
  readonly key?: string;
}

/**
 * Turn a failed RowEditable write's error into structured facts the UI can
 * word for a human — but only when the source recognizes the failure; null
 * means "show the raw message". Optional (ISP), like EditPreviewable: a source
 * that can't classify its driver errors simply doesn't implement it.
 */
export interface WriteErrorExplainable {
  explainWriteError(error: DataSourceError): WriteRefusal | null;
}

/**
 * Render rows as runnable `INSERT` statements for a data dump — dialect-correct
 * identifiers and value literals. No `CREATE`/`ON CONFLICT`: the dump appends to
 * an already-existing table, and a duplicate key errors (fail-stop). The
 * import-friendly export format (one runnable file), driven by the SQL dialect.
 */
export interface SqlDumpable {
  insertDump(ref: ObjectRef, columns: readonly ColumnMeta[], rows: readonly Row[]): string;
}

/** A scoped execution handle inside a transaction. */
export interface Tx {
  execute(query: Query): Promise<ResultSet>;
}

/** begin/commit/rollback around a unit of work. */
export interface Transactional {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
}

// (Streamable arrives in a later phase — the model is designed for it now so
//  adding it touches no existing code.)

// ── Type guards: narrow a DataSource to a capability ──────────────────────

export const asValueReadable = (s: DataSource): (DataSource & ValueReadable) | null =>
  typeof (s as Partial<ValueReadable>).readValue === 'function'
    ? (s as DataSource & ValueReadable)
    : null;

export const asQueryable = (s: DataSource): (DataSource & Queryable) | null =>
  typeof (s as Partial<Queryable>).execute === 'function'
    ? (s as DataSource & Queryable)
    : null;

export const asSqlVocabulary = (
  s: DataSource,
): (DataSource & SqlVocabulary) | null =>
  typeof (s as Partial<SqlVocabulary>).completionKeywords === 'function' &&
  typeof (s as Partial<SqlVocabulary>).qualify === 'function'
    ? (s as DataSource & SqlVocabulary)
    : null;

export const asIntrospectable = (
  s: DataSource,
): (DataSource & SchemaIntrospectable) | null =>
  typeof (s as Partial<SchemaIntrospectable>).introspect === 'function'
    ? (s as DataSource & SchemaIntrospectable)
    : null;

export const asRelationIntrospectable = (
  s: DataSource,
): (DataSource & RelationIntrospectable) | null =>
  typeof (s as Partial<RelationIntrospectable>).relations === 'function'
    ? (s as DataSource & RelationIntrospectable)
    : null;

export const asBulkIntrospectable = (
  s: DataSource,
): (DataSource & BulkIntrospectable) | null =>
  typeof (s as Partial<BulkIntrospectable>).describeAll === 'function'
    ? (s as DataSource & BulkIntrospectable)
    : null;

export const asBrowsable = (s: DataSource): (DataSource & Browsable) | null =>
  typeof (s as Partial<Browsable>).browse === 'function'
    ? (s as DataSource & Browsable)
    : null;

export const asBrowsePreviewable = (
  s: DataSource,
): (DataSource & BrowsePreviewable) | null =>
  typeof (s as Partial<BrowsePreviewable>).previewBrowse === 'function'
    ? (s as DataSource & BrowsePreviewable)
    : null;

export const asEditPreviewable = (
  s: DataSource,
): (DataSource & EditPreviewable) | null => {
  const preview = s as Partial<EditPreviewable>;
  return typeof preview.previewInsert === 'function' &&
    typeof preview.previewUpdate === 'function' &&
    typeof preview.previewDelete === 'function'
    ? (s as DataSource & EditPreviewable)
    : null;
};

export const asDdlScriptable = (
  s: DataSource,
): (DataSource & DdlScriptable) | null =>
  typeof (s as Partial<DdlScriptable>).dropStatement === 'function'
    ? (s as DataSource & DdlScriptable)
    : null;

export const asRowEditable = (
  s: DataSource,
): (DataSource & RowEditable) | null => {
  const editable = s as Partial<RowEditable>;
  return typeof editable.insert === 'function' &&
    typeof editable.update === 'function' &&
    typeof editable.delete === 'function'
    ? (s as DataSource & RowEditable)
    : null;
};

export const asWriteErrorExplainable = (
  s: DataSource,
): (DataSource & WriteErrorExplainable) | null =>
  typeof (s as Partial<WriteErrorExplainable>).explainWriteError === 'function'
    ? (s as DataSource & WriteErrorExplainable)
    : null;

export const asTransactional = (
  s: DataSource,
): (DataSource & Transactional) | null =>
  typeof (s as Partial<Transactional>).transaction === 'function'
    ? (s as DataSource & Transactional)
    : null;

export const asSqlDumpable = (s: DataSource): (DataSource & SqlDumpable) | null =>
  typeof (s as Partial<SqlDumpable>).insertDump === 'function'
    ? (s as DataSource & SqlDumpable)
    : null;
