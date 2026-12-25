/**
 * SQL-editor feature slice — the editor text/caret mirror, execution (with the
 * destructive-statement guard), per-connection history, schema-aware completion
 * (catalog build + candidates), and NL→SQL. Extracted from the store's single
 * closure; the store root composes it and borrows `buildCatalog` for the lazy
 * build on first editor focus.
 */

import type { StoreApi } from 'zustand/vanilla';
import type { AppState, ResolvedAssistantInput } from '../store.ts';
import {
  asBulkIntrospectable,
  asDdlScriptable,
  asIntrospectable,
  asRelationIntrospectable,
  asSqlVocabulary,
  type DataSource,
} from '../../../domain/datasource/DataSource.ts';
import {
  columnsOf,
  insertBehaviorOf,
  objectRefKey,
  sectionsFor,
} from '../../../domain/datasource/schema.ts';
import type { ColumnDef, ObjectRef, Relation } from '../../../domain/datasource/schema.ts';
import type { ConnectionProfile } from '../../../domain/connection/ConnectionProfile.ts';
import { fromError } from '../appError.ts';
import { runQuery } from '../../../application/usecases/RunQuery.ts';
import { generateSql } from '../../../application/usecases/GenerateSql.ts';
import { classifyStatement, dangerKind } from '../../../domain/query/classify.ts';
import type { DangerKind } from '../../../domain/query/classify.ts';
import type {
  ColumnFact,
  SqlGenerator,
  SchemaContext,
  SchemaFragment,
  SchemaRelation,
} from '../../../application/ports/SqlGenerator.ts';
import { isInputRequest } from '../../../application/ports/SqlGenerator.ts';
import {
  relationForInputNeed,
  type ReferenceChoice,
  type ReferencePickerRequest,
} from '../referencePicker.ts';
import type { QueryHistoryStore } from '../../../application/ports/QueryHistoryStore.ts';
import { complete } from '../../completion/sqlCompleter.ts';
import type { CompletionCandidate, SchemaCatalog } from '../../completion/sqlCompleter.ts';
import { dialectLabel } from '../../tree/tree.ts';

/** How many recent statements the SQL editor history keeps, per connection. */
export const HISTORY_LIMIT = 100;
/** In-memory submitted prompts available to the active Ask AI input. */
const NL_HISTORY_LIMIT = 50;
const WHERE_START = /^\s*where\b/i;
/** Tables whose columns are loaded for completion and NL→SQL. Schema + table
 *  names are unbounded — one introspection covers them — while columns are
 *  capped because both paths scale with it: the batched query's parameter count
 *  and result size, and the per-object fallback's round-trips. Beyond the cap,
 *  table/schema completion still works; those tables just carry no columns, and
 *  the NL→SQL context reports them as unsent rather than sending a bare name. */
const CATALOG_DESCRIBE_LIMIT = 200;

/** The facts about a column that change the SQL a model writes — the rest of
 *  `ColumnDef` (jsonKind, valueKind) steers editors, not generation. */
const toFacts = (cols: readonly ColumnDef[]): ColumnFact[] =>
  cols.map((c) => {
    const insertBehavior = insertBehaviorOf(c);
    return {
      name: c.name,
      type: c.dataType,
      nullable: c.nullable,
      primaryKey: c.isPrimaryKey,
      insertBehavior,
      ...(c.enumValues && c.enumValues.length > 0 ? { enumValues: c.enumValues } : {}),
    };
  });

/**
 * How many columns the NL→SQL schema context may carry. This is a CONTEXT
 * BUDGET, not an assumption about how schemas are organised: a database that
 * fits is sent whole however its tables are arranged, and only one too large to
 * fit gets trimmed — by relevance, starting from the table the user is on.
 *
 * Roughly 12k tokens at ~8 tokens per rendered column, which leaves the question,
 * the schema prose and the answer comfortable room in a modern context window.
 */
const SCHEMA_CONTEXT_COLUMN_BUDGET = 1500;

/**
 * How far to walk declared foreign keys out from the table in view when
 * deciding what is relevant. Two hops reaches a junction table's far side
 * (insight → junction → evidence), which is where hand-written joins on a real
 * schema stop being one-step. (docs/adr/0016)
 */
const RELATION_HOPS = 2;

/**
 * How many omitted table NAMES to list. A name costs a fraction of a table's
 * columns, so listing them restores "the model knows what exists" for a
 * fraction of what sending them cost — but on a schema with thousands of tables
 * even names add up, and past some point a list is no longer navigable anyway.
 */
const OMITTED_NAME_LIMIT = 400;

/**
 * Tables connected to `focus` within `hops` declared foreign keys, keyed the
 * same way the context keys tables. Edges are undirected: a join reads the same
 * either way, so a parent is as reachable as a child.
 */
const reachableFrom = (
  relations: readonly Relation[],
  focusKey: string,
  hops: number,
): ReadonlySet<string> => {
  const neighbours = new Map<string, string[]>();
  const link = (a: string, b: string): void => {
    const bucket = neighbours.get(a);
    if (bucket) bucket.push(b);
    else neighbours.set(a, [b]);
  };
  for (const r of relations) {
    const from = objectRefKey(r.from);
    const to = objectRefKey(r.to);
    link(from, to);
    link(to, from);
  }

  const seen = new Set([focusKey]);
  let frontier = [focusKey];
  for (let h = 0; h < hops && frontier.length > 0; h++) {
    const next: string[] = [];
    for (const t of frontier) {
      for (const n of neighbours.get(t) ?? []) {
        if (seen.has(n)) continue;
        seen.add(n);
        next.push(n);
      }
    }
    frontier = next;
  }
  return seen;
};

/**
 * Tables the question names outright. Matching is on whole identifier TOKENS,
 * not substrings: the question is split on everything that cannot be part of a
 * SQL identifier — which makes CJK text a separator too — so `orders` in "有多少
 * orders" matches while `order` inside `order_items` does not. A qualified name
 * (`vendor.invoices`) is matched as written.
 *
 * Being named is stronger evidence of relevance than any graph distance, so a
 * mentioned table is pinned regardless of where the relation walk reaches.
 */
const mentionedIn = (
  question: string,
  tables: readonly { name: string; namespace?: string }[],
): ReadonlySet<string> => {
  const text = question.toLowerCase();
  const tokens = new Set(text.match(/[a-z_][a-z0-9_]*/g) ?? []);
  const named = new Set<string>();
  for (const t of tables) {
    const bare = t.namespace ? t.name.slice(t.namespace.length + 1) : t.name;
    if (tokens.has(bare.toLowerCase()) || text.includes(t.name.toLowerCase())) {
      named.add(t.name);
    }
  }
  return named;
};

/**
 * Project the completion catalog into the NL→SQL schema context: a namespaced
 * table carries its schema (`sales.orders`) so the model qualifies FROM the same
 * way the schema lists it; sources without namespaces stay bare.
 *
 * Tables are ordered by relevance to the question and to the table in view —
 * the table itself and any the question names, then whatever declared foreign
 * keys reach within `RELATION_HOPS`, then the rest of its own namespace, then
 * everything else — and taken until the column budget runs out. Ordering by name
 * within each band keeps the prompt stable across calls, so a regression in
 * generation quality is never an artefact of a reshuffled schema.
 *
 * When the source reports relations AND the user is on a table, that last band
 * is not merely ranked last, it is DROPPED: measured on a real database, sending
 * 12 related tables scored the same as sending all 61 while costing a tenth of
 * the prompt, and the 49 dropped ones were another product's schema sharing the
 * server. Without relations there is no evidence of relevance, so nothing is
 * dropped and the budget rule stands alone. A source with no namespaces (SQLite)
 * has one band-2 covering everything, so it keeps its whole schema either way.
 *
 * What doesn't fit — or falls outside that relevance, or whose columns the
 * catalog never loaded — is REPORTED, not silently dropped: the model is told
 * how many tables it hasn't seen and which schemas they live in, so it can say a
 * request needs one instead of inventing its columns. (docs/adr/0016 §2)
 *
 * The declared keys are then SENT as well, not just spent on the selection: they
 * decide which tables are relevant AND how those tables join. Only edges with
 * both ends in the sent set survive — one pointing at a table the model cannot
 * see names a join it cannot write.
 */
const schemaContextFor = (
  cat: SchemaCatalog,
  focus?: ObjectRef | null,
  question = '',
): SchemaContext => {
  const namespaced = new Set<string>();
  const all: {
    name: string;
    namespace?: string;
    columns: readonly ColumnFact[];
  }[] = [];
  for (const [ns, names] of Object.entries(cat.tablesBySchema)) {
    for (const n of names) {
      namespaced.add(n);
      const key = `${ns}.${n}`;
      all.push({
        name: key,
        namespace: ns,
        columns: toFacts(cat.columnsByTable[key] ?? cat.columnsByTable[n] ?? []),
      });
    }
  }
  for (const n of cat.tables) {
    if (!namespaced.has(n)) {
      all.push({ name: n, columns: toFacts(cat.columnsByTable[n] ?? []) });
    }
  }

  const focusKey = focus ? objectRefKey(focus) : null;
  const named = mentionedIn(question, all);
  const reachable = focusKey
    ? reachableFrom(cat.relations, focusKey, RELATION_HOPS)
    : new Set<string>();
  const band = (t: (typeof all)[number]): number =>
    t.name === focusKey || named.has(t.name)
      ? 0
      : reachable.has(t.name)
        ? 1
        : focus && t.namespace === focus.namespace
          ? 2
          : 3;

  // Relevance becomes a cut, not just an order, once there are declared edges to
  // judge it by — otherwise every band is merely ranked and the budget decides.
  const lastBand = focusKey && cat.relations.length > 0 ? 2 : 3;

  // Take from every namespace in turn rather than in one flat alphabetical run.
  // Under budget the order is cosmetic; over budget it decides what the model
  // never sees, and a flat sort makes the ALPHABET that decision — measured on a
  // real database, `drizzle` and `mastra` exhausted the budget before `public`
  // was reached, so the business tables were the ones dropped. Round-robin means
  // a small namespace is sent whole and only large ones get truncated, without
  // anyone having to declare which namespace matters.
  const seenPerNamespace = new Map<string, number>();
  const ordered = all
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => {
      const ns = t.namespace ?? '';
      const turn = seenPerNamespace.get(ns) ?? 0;
      seenPerNamespace.set(ns, turn + 1);
      return { ...t, turn, band: band(t) };
    })
    .sort(
      (a, b) => a.band - b.band || a.turn - b.turn || a.name.localeCompare(b.name),
    );

  const tables: { name: string; columns: readonly ColumnFact[] }[] = [];
  const omittedSchemas = new Set<string>();
  const omittedNames: string[] = [];
  let spent = 0;
  let omittedCount = 0;
  for (const t of ordered) {
    // A table the catalog never described — past CATALOG_DESCRIBE_LIMIT, or a
    // describe that failed — is REPORTED, never sent as an empty shell. Rendered
    // as `orders()` it reads to the model as "a table with no columns": listed,
    // so the prompt's rule against asking for unlisted tables applies, and its
    // columns are then invented. That is the silent substitution this whole path
    // exists to prevent, and it costs no budget, so it would always "fit".
    // Reported instead, the follow-up resolves it — `resolveTables` describes a
    // table whose columns the catalog lacks.
    const known = t.columns.length > 0;
    // The first table is always sent, even if it alone exceeds the budget — an
    // empty schema context is worse than an oversized one.
    const fits =
      tables.length === 0 ||
      spent + t.columns.length <= SCHEMA_CONTEXT_COLUMN_BUDGET;
    if (known && t.band <= lastBand && fits) {
      tables.push({ name: t.name, columns: t.columns });
      spent += t.columns.length;
    } else {
      omittedCount += 1;
      if (t.namespace !== undefined) omittedSchemas.add(t.namespace);
      if (omittedNames.length < OMITTED_NAME_LIMIT) omittedNames.push(t.name);
    }
  }

  // Edges are kept only where BOTH ends were sent: one pointing at a table the
  // model cannot see names a join it cannot write. This is also why relations
  // are computed here rather than passed through — the cut above decides which
  // edges are still meaningful.
  const sent = new Set(tables.map((t) => t.name));
  const relations: SchemaRelation[] = [];
  for (const r of cat.relations) {
    const from = objectRefKey(r.from);
    const to = objectRefKey(r.to);
    if (sent.has(from) && sent.has(to)) {
      relations.push({ from, columns: r.columns, to, refColumns: r.refColumns });
    }
  }

  return {
    tables,
    ...(relations.length > 0 ? { relations } : {}),
    ...(omittedCount === 0
      ? {}
      : {
          omitted: {
            tableCount: omittedCount,
            schemas: [...omittedSchemas].sort(),
            names: omittedNames.sort(),
          },
        }),
  };
};

/** Presentation wording for a structured danger kind — the dialog headline. */
const dangerHeadline = (kind: DangerKind, sql: string): string => {
  switch (kind) {
    case 'drop':
      return 'DROP — irreversible';
    case 'drop-type':
      return 'DROP TYPE — a shared type; refused while any column still uses it';
    case 'truncate':
      return 'TRUNCATE — irreversible';
    case 'unqualified-write': {
      const verb = sql.match(/^[a-z]+/i)?.[0]?.toUpperCase() ?? 'WRITE';
      return `${verb} with no WHERE — affects ALL rows`;
    }
  }
};

export interface EditorSliceCtx {
  readonly set: StoreApi<AppState>['setState'];
  readonly get: StoreApi<AppState>['getState'];
  /** The live connection (owned by the store root; null when disconnected). */
  readonly source: () => DataSource | null;
  readonly generator: SqlGenerator | null;
  readonly historyStore: QueryHistoryStore | null;
  /** Root-owned: re-list objects after a DDL statement changes the schema. */
  readonly reloadObjects: () => Promise<void>;
  /** Root-owned: the active connection's profile (for the NL dialect). */
  readonly activeProfile: () => ConnectionProfile | null;
}

export type EditorActions = Pick<
  AppState,
  | 'setQuery'
  | 'toggleCompletions'
  | 'submitEditor'
  | 'executeQuery'
  | 'cancelQuery'
  | 'refreshQuery'
  | 'historyPrev'
  | 'historyNext'
  | 'moveCompletion'
  | 'dismissCompletions'
  | 'acceptCompletion'
  | 'beginNl'
  | 'cancelAssistant'
  | 'generateFromNl'
  | 'applyAssistantReference'
  | 'repairFailedQuery'
>;

export interface EditorSlice {
  readonly actions: EditorActions;
  /** Build the completion catalog once per connection (lazy, on editor focus). */
  readonly buildCatalog: () => Promise<void>;
}

export const createEditorSlice = (ctx: EditorSliceCtx): EditorSlice => {
  const { set, get, source, generator, historyStore, reloadObjects, activeProfile } = ctx;
  // Request ownership stays at the presentation boundary that starts/cancels it.
  // The signal crosses the port; the controller itself never leaks into state.
  let generationAbort: AbortController | null = null;
  let queryAbort: AbortController | null = null;
  let queryEpoch = 0;

  const assistantReferenceRequest = (question: string): ReferencePickerRequest => ({
    prompt: question,
    onChoose: (choice) => get().applyAssistantReference(choice),
    onCancel: () => {
      set({
        assistantClarification: null,
        notice: 'AI clarification cancelled',
      });
    },
  });

  /** Describe a bounded object set, keeping the bulk fast path and filling any
   * holes through the ordinary introspection capability. */
  const describeObjects = async (
    active: DataSource,
    objects: readonly ObjectRef[],
    seed: Readonly<Record<string, readonly ColumnDef[]>> = {},
  ): Promise<Record<string, readonly ColumnDef[]>> => {
    const introspectable = asIntrospectable(active);
    const columnsByTable: Record<string, readonly ColumnDef[]> = { ...seed };
    if (!introspectable || objects.length === 0) return columnsByTable;
    const record = (ref: ObjectRef, columns: readonly ColumnDef[]): void => {
      columnsByTable[objectRefKey(ref)] = columns;
      columnsByTable[ref.name] ??= columns;
    };
    const bulk = asBulkIntrospectable(active);
    const batched = bulk ? await bulk.describeAll(objects) : null;
    const missing = batched
      ? objects.filter((ref) => {
          const columns = batched.get(objectRefKey(ref));
          if (columns) record(ref, columns);
          return columns === undefined;
        })
      : objects;
    await Promise.all(
      missing.map(async (ref) => {
        try {
          record(ref, columnsOf(await introspectable.describe(ref)));
        } catch {
          /* skip an object this role cannot describe */
        }
      }),
    );
    return columnsByTable;
  };

  interface QueryRequest {
    readonly controller: AbortController;
    readonly epoch: number;
  }

  const beginQuery = (
    statement: string,
    kind: 'execute' | 'refresh',
  ): QueryRequest => {
    queryAbort?.abort();
    const controller = new AbortController();
    const request = { controller, epoch: ++queryEpoch };
    queryAbort = controller;
    set({
      mode: 'querying',
      queryActivity: { kind, statement, startedAt: Date.now() },
      notice: null,
    });
    return request;
  };

  const settleQuery = (request: QueryRequest): boolean => {
    if (queryAbort !== request.controller || queryEpoch !== request.epoch) return false;
    queryAbort = null;
    return true;
  };

  const cancelQuery = (): void => {
    const controller = queryAbort;
    if (!controller) return;
    queryAbort = null;
    queryEpoch += 1;
    controller.abort();
    if (get().mode === 'querying') {
      set({ mode: 'normal', queryActivity: null, notice: 'query cancelled' });
    }
  };

  /** Every programmatic draft replacement invalidates the prior execution
   *  failure. Keeping this projection local makes history, completion, AI and
   *  successful execution share that invariant without scattered cleanup. */
  const draftReplacement = (
    text: string,
    caret = text.length,
    completions: CompletionCandidate[] = [],
  ): Pick<
    AppState,
    | 'queryText'
    | 'editorCaret'
    | 'assistantError'
    | 'assistantExplanation'
    | 'assistantKind'
    | 'queryFailure'
    | 'completions'
    | 'completionIndex'
  > => ({
    queryText: text,
    editorCaret: caret,
    assistantError: null,
    assistantExplanation: null,
    assistantKind: null,
    queryFailure: null,
    completions,
    completionIndex: 0,
  });

  /** Run the editor's SQL and take over the shared grid with the result. The
   *  execution proper, shared by the direct run and the guarded (confirmed)
   *  path so the two can't drift. */
  const runEditorSql = async (text: string, queryTable: ObjectRef | null = null): Promise<void> => {
    const active = source();
    if (!active) return;
    const { history } = get();
    const request = beginQuery(text, 'execute');
    set({ assistantError: null, queryFailure: null });
    const r = await runQuery(active, text, request.controller.signal);
    if (!settleQuery(request)) return;
    if (!r.ok) {
      set({
        mode: 'normal',
        queryActivity: null,
        queryFailure: { statement: text, databaseError: r.error.message },
        queryElapsedMs: null,
      });
      // A DROP refused because dependents exist can be retried with CASCADE —
      // a heavier hammer, so it gets its own confirm rather than auto-running.
      // Name the objects CASCADE would also drop so the choice is informed.
      const cascade = asDdlScriptable(active)?.cascadeRetry(text, r.error) ?? null;
      if (cascade) {
        set({
          mode: 'confirm',
          queryActivity: null,
          focus: 'grid',
          pending: {
            // A type's dependents are columns in live tables, not standalone
            // objects — CASCADE alters those tables, so say so plainly.
            title: /^\s*drop\s+type\b/i.test(text)
              ? 'Columns still use this type — CASCADE will DROP them from their tables'
              : 'Other objects depend on it — drop them too?',
            statement: cascade.sql,
            details: cascade.dependents,
            tone: 'danger',
            run: () => runEditorSql(cascade.sql),
          },
        });
      }
      return;
    }
    // Record in history, skipping an immediate duplicate and keeping only the
    // most recent HISTORY_LIMIT entries.
    const nextHistory = (
      history[history.length - 1] === text ? history : [...history, text]
    ).slice(-HISTORY_LIMIT);
    // The result takes over the shared grid as a read-only 'query' surface.
    // The browsed table is dropped (current=null) so its row ops can't fire
    // on a query result; re-selecting it in the sidebar returns to browse.
    set({
      mode: 'normal',
      queryActivity: null,
      surface: 'query',
      current: null,
      queryTable,
      pkColumns: [],
      // The editor echoes the executed statement: clear the draft so the
      // placeholder shows `text`, the SQL that produced this result.
      statement: text,
      ...draftReplacement('', 0),
      result: r.value.result,
      filterReturnPoint: null,
      total: r.value.result.rows.length,
      queryElapsedMs: r.value.elapsedMs,
      gridRow: 0,
      gridCol: 0,
      mainTab: 'data',
      structure: null,
      structureRelations: [],
      focus: 'grid',
      history: nextHistory,
      historyIndex: null,
    });
    const id = get().activeId;
    if (id && historyStore) void historyStore.save(id, nextHistory);
    // A DDL statement (CREATE/DROP/ALTER/TRUNCATE/…) changed the schema, so the
    // tree and completion catalog are now stale — reload them in the background
    // (fire-and-forget) so the result shows immediately and the tree catches up.
    if (classifyStatement(text) === 'ddl') void reloadObjects();
  };

  /** Recompute completions for the editor text at `caret`. Keywords complete
   *  even before the catalog loads (it may still be null); schema/table/column
   *  candidates join in once it is built — so typing a DROP/SELECT is never dead
   *  while introspecting. */
  const completionsFor = (text: string, caret: number): CompletionCandidate[] => {
    const { catalog, current, queryTable, result } = get();
    // Both browse and WHERE results project every column, even when the
    // catalog hasn't loaded yet or this table falls outside its describe cap.
    const tableResult = current || queryTable ? result : null;
    const columns = WHERE_START.test(text) ? tableResult?.columns ?? [] : undefined;
    return [...complete(text, catalog, caret, columns).candidates];
  };

  /** Build the schema/table/column catalog once — it feeds both schema-aware
   *  completion and the NL→SQL schema context. Schema + table names come from
   *  the single introspection; columns come from one batched query when the
   *  source can do that, else from a per-object describe each, bounded by
   *  `CATALOG_DESCRIBE_LIMIT`. */
  const buildCatalogOnce = async (): Promise<void> => {
    const active = source();
    if (!active) return;
    const introspectable = asIntrospectable(active);
    if (!introspectable) return;
    try {
      const snapshot = await introspectable.introspect();
      // Completion only wants column-bearing objects (tables/views), not the
      // index/trigger/… kinds that have no columns.
      const objects = snapshot.objects.filter((o) =>
        sectionsFor(o.kind).includes('columns'),
      );

      const schemas = [
        ...new Set(
          objects.map((o) => o.namespace).filter((s): s is string => !!s),
        ),
      ];
      const tables = [...new Set(objects.map((o) => o.name))];
      const tablesBySchema: Record<string, string[]> = {};
      for (const o of objects) {
        if (o.namespace) (tablesBySchema[o.namespace] ??= []).push(o.name);
      }

      // Edges are a bonus, never a precondition: a source without the capability
      // (or whose catalog the connected role cannot read) still gets a catalog,
      // and the context selection falls back to its layout-agnostic ordering.
      const relationSource = asRelationIntrospectable(active);
      const foreignKeys = relationSource
        ? await relationSource.relations().catch(() => [])
        : [];
      const { current, queryTable } = get();
      const focus = current ?? queryTable;
      const focusKey = focus ? objectRefKey(focus) : null;
      const related = focusKey
        ? reachableFrom(foreignKeys, focusKey, RELATION_HOPS)
        : new Set<string>();
      const wanted = objects
        .map((ref, index) => ({
          ref,
          index,
          rank: objectRefKey(ref) === focusKey ? 0 : related.has(objectRefKey(ref)) ? 1 : 2,
        }))
        .sort((a, b) => a.rank - b.rank || a.index - b.index)
        .slice(0, CATALOG_DESCRIBE_LIMIT)
        .map(({ ref }) => ref);
      const columnsByTable = await describeObjects(active, wanted);

      set({
        catalog: {
          keywords: [...(asSqlVocabulary(active)?.completionKeywords() ?? [])],
          schemas,
          tables,
          tablesBySchema,
          columnsByTable,
          relations: foreignKeys,
        },
      });
    } catch {
      /* completion simply stays empty if introspection fails */
    }
  };

  /** A catalog may have been built before the user opened the current table.
   * Hydrate that focus and its relation neighbourhood before constructing the
   * model context, so the global describe cap cannot erase the table in view. */
  const ensureFocusCatalog = (focus?: ObjectRef | null): Promise<void> | null => {
    const cat = get().catalog;
    const active = source();
    if (!cat || !active || !focus) return null;
    const keys = reachableFrom(cat.relations, objectRefKey(focus), RELATION_HOPS);
    const refsByKey = new Map<string, ObjectRef>([[objectRefKey(focus), focus]]);
    for (const relation of cat.relations) {
      refsByKey.set(objectRefKey(relation.from), relation.from);
      refsByKey.set(objectRefKey(relation.to), relation.to);
    }
    const missing = [...keys]
      .filter((key) => (cat.columnsByTable[key]?.length ?? 0) === 0)
      .flatMap((key) => {
        const ref = refsByKey.get(key);
        return ref ? [ref] : [];
      });
    if (missing.length === 0) return null;
    return describeObjects(active, missing, cat.columnsByTable).then((columnsByTable) => {
      if (get().catalog === cat) set({ catalog: { ...cat, columnsByTable } });
    });
  };

  /**
   * Serve the generator's follow-up: turn the names it asked for into schema
   * entries. Resolution is from the catalog, which already holds every table's
   * columns — the trim is a choice about what to SEND, not about what is known,
   * so the answer costs no database round trip. Only a table beyond the
   * catalog's describe limit needs one.
   *
   * A name that resolves to nothing is silently absent: the retry is told what
   * is still missing and answers (or declines) with that in hand.
   */
  const resolveTables = async (
    names: readonly string[],
  ): Promise<SchemaFragment> => {
    const cat = get().catalog;
    if (!cat) return { tables: [] };
    const active = source();

    // The model may write the name quoted, qualified, or bare; compare on the
    // bare characters so `"vendor"."invoices"` and `invoices` both land.
    const plain = (s: string): string => s.replace(/["`\s]/g, '').toLowerCase();
    const namespaced = new Set(Object.values(cat.tablesBySchema).flat());
    const catalogRefs: ObjectRef[] = [
      ...Object.entries(cat.tablesBySchema).flatMap(([namespace, tableNames]) =>
        tableNames.map((name): ObjectRef => ({ namespace, name, kind: 'table' })),
      ),
      ...cat.tables
        .filter((name) => !namespaced.has(name))
        .map((name): ObjectRef => ({ name, kind: 'table' })),
    ];
    const refOf = (raw: string): ObjectRef | null => {
      const wanted = plain(raw);
      const qualified = catalogRefs.filter((ref) => plain(objectRefKey(ref)) === wanted);
      if (qualified.length === 1) return qualified[0] ?? null;
      const bare = catalogRefs.filter((ref) => plain(ref.name) === wanted);
      return bare.length === 1 ? bare[0] ?? null : null;
    };

    const requested = new Map<string, ObjectRef>();
    for (const raw of names) {
      const ref = refOf(raw);
      if (ref) requested.set(objectRefKey(ref), ref);
    }
    const resolved = new Map(requested);
    for (const relation of cat.relations) {
      const from = objectRefKey(relation.from);
      const to = objectRefKey(relation.to);
      if (requested.has(from) || requested.has(to)) {
        resolved.set(from, relation.from);
        resolved.set(to, relation.to);
      }
    }
    const refs = [...resolved.values()];
    const columnsByTable = active
      ? await describeObjects(
          active,
          refs.filter((ref) => (cat.columnsByTable[objectRefKey(ref)]?.length ?? 0) === 0),
          cat.columnsByTable,
        )
      : { ...cat.columnsByTable };
    if (get().catalog === cat) set({ catalog: { ...cat, columnsByTable } });

    const tables = [...resolved.keys()].flatMap((name) => {
      const columns = columnsByTable[name];
      return columns && columns.length > 0 ? [{ name, columns: toFacts(columns) }] : [];
    });
    const returned = new Set(tables.map((table) => table.name));
    const relations = cat.relations.flatMap((relation): SchemaRelation[] => {
      const from = objectRefKey(relation.from);
      const to = objectRefKey(relation.to);
      return returned.has(from) && returned.has(to)
        ? [{ from, columns: relation.columns, to, refColumns: relation.refColumns }]
        : [];
    });
    return {
      tables,
      ...(relations.length > 0 ? { relations } : {}),
    };
  };

  /** The build currently in flight, so a second caller joins it instead of
   *  starting a rival one. Cleared on settle: a later call after a failed build
   *  should retry, not inherit the failure. */
  let catalogBuild: Promise<void> | null = null;
  const buildCatalog = (): Promise<void> => {
    catalogBuild ??= buildCatalogOnce().finally(() => {
      catalogBuild = null;
    });
    return catalogBuild;
  };

  const providerValue = (
    value: ReferenceChoice['values'][number]['value'],
  ): string | number | boolean | null => {
    if (typeof value === 'bigint') return value.toString();
    if (value instanceof Uint8Array) {
      return [...value].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    }
    return value;
  };

  const runGeneration = async (
    nl: string,
    resolvedInputs: readonly ResolvedAssistantInput[],
    recordHistory: boolean,
  ): Promise<void> => {
    if (!generator) return;
    const { current, queryTable, queryText, statement, nlHistory } = get();
    const table = current ?? queryTable;
    const currentSql = queryText.trim() || statement;
    generationAbort?.abort();
    const controller = new AbortController();
    generationAbort = controller;
    const nextNlHistory = recordHistory
      ? (
          nlHistory[nlHistory.length - 1] === nl ? nlHistory : [...nlHistory, nl]
        ).slice(-NL_HISTORY_LIMIT)
      : nlHistory;
    set({
      mode: 'generating',
      assistantError: null,
      assistantClarification: null,
      referencePicker: null,
      notice: null,
      nlHistory: nextNlHistory,
    });
    if (!get().catalog) await buildCatalog();
    const focusHydration = ensureFocusCatalog(table);
    if (focusHydration) await focusHydration;
    if (generationAbort !== controller) return;
    const schema: SchemaContext = (() => {
      const cat = get().catalog;
      const relevance = currentSql ? `${nl}\n${currentSql}` : nl;
      return cat ? schemaContextFor(cat, table, relevance) : { tables: [] };
    })();
    const focus = table ? objectRefKey(table) : undefined;
    const profile = activeProfile();
    const dialect = profile ? dialectLabel(profile.driver) : 'SQL';
    const r = await generateSql(
      generator,
      {
        task: {
          kind: 'generate',
          prompt: nl,
          ...(currentSql ? { currentSql } : {}),
          ...(focus ? { focus } : {}),
          ...(resolvedInputs.length > 0 ? { resolvedInputs } : {}),
        },
        schema,
        dialect,
        canRequestInput: resolvedInputs.length === 0,
      },
      {
        signal: controller.signal,
        ...(schema.omitted ? { lookup: resolveTables } : {}),
      },
    );
    if (generationAbort !== controller) return;
    generationAbort = null;
    if (!r.ok) {
      set({ mode: 'normal', assistantError: r.error.message });
      return;
    }
    if (isInputRequest(r.value)) {
      if (resolvedInputs.length > 0) {
        set({ mode: 'normal', assistantError: 'the model requested input after it was supplied' });
        return;
      }
      const first = r.value.needInput[0];
      const relation = first
        ? relationForInputNeed(first, [
            ...(get().catalog?.relations ?? []),
            ...get().structureRelations,
          ])
        : null;
      if (!first || !relation) {
        set({
          mode: 'normal',
          assistantError: first?.question ?? 'the model requested an unknown foreign key',
        });
        return;
      }
      set({
        mode: 'normal',
        assistantClarification: {
          prompt: nl,
          needs: r.value.needInput,
          index: 0,
          resolvedInputs: [],
        },
      });
      await get().openReferencePicker(
        assistantReferenceRequest(first.question),
        relation,
      );
      return;
    }
    set({
      mode: 'normal',
      ...draftReplacement(r.value.sql),
      assistantExplanation: r.value.explanation,
      assistantKind: r.value.kind,
      focus: 'editor',
      editorExpanded: true,
    });
  };

  const actions: EditorActions = {
    setQuery: (value, caret) => {
      const c = caret ?? value.length;
      // A real edit changes the text; only then reset the history cursor (you're
      // back on a fresh draft) and drop the last run's error — it described the
      // OLD text, so keeping it would outrank (and hide) the completions this
      // keystroke just produced. A SAME-text write is the <textarea> echoing a
      // programmatic setText (history/NL/clear) back through onContentChange —
      // keep historyIndex so ↓ (historyNext) can still step forward. Completions
      // track the caret; suppressed while the toggle is off.
      const changed = value !== get().queryText;
      const completions = get().completionsOn ? completionsFor(value, c) : [];
      set(changed
        ? { ...draftReplacement(value, c, completions), historyIndex: null }
        : { queryText: value, editorCaret: c, completions, completionIndex: 0 });
    },

    toggleCompletions: () => {
      const on = !get().completionsOn;
      const { queryText, editorCaret } = get();
      set({
        completionsOn: on,
        completions: on ? completionsFor(queryText, editorCaret) : [],
        completionIndex: 0,
      });
    },

    submitEditor: () => {
      const { completionsOn, completions } = get();
      if (completionsOn && completions.length > 0) {
        get().acceptCompletion();
        return;
      }
      void get().executeQuery();
    },

    executeQuery: async () => {
      const active = source();
      if (!active) return;
      const { queryText, current, queryTable } = get();
      let text = queryText.trim();
      if (!text) return;
      let table: ObjectRef | null = null;
      if (WHERE_START.test(text)) {
        table = current ?? queryTable;
        if (table?.kind !== 'table' && table?.kind !== 'view') {
          set({ notice: 'open a table or view before using WHERE' });
          return;
        }
        const vocabulary = asSqlVocabulary(active);
        if (!vocabulary) {
          set({ notice: 'this source does not support WHERE shorthand' });
          return;
        }
        text = `SELECT * FROM ${vocabulary.qualify(table)} ${text}`;
      }
      // A destructive statement (unqualified UPDATE/DELETE, or DROP/TRUNCATE)
      // stages a confirm rather than running straight off the editor's ⏎. Focus
      // leaves the editor so its native input can't swallow the y/n the prompt
      // is waiting on.
      const kind = dangerKind(text);
      if (kind) {
        set({
          mode: 'confirm',
          focus: 'grid',
          pending: {
            title: dangerHeadline(kind, text),
            statement: text,
            tone: 'danger',
            run: () => runEditorSql(text),
          },
        });
        return;
      }
      await runEditorSql(text, table);
    },

    refreshQuery: async () => {
      const active = source();
      const { surface, statement } = get();
      if (!active || surface !== 'query' || !statement) return;
      // Refreshing a write/DDL would re-execute its side effects (a second
      // INSERT inserts again) — that rerun must stay a deliberate editor ⏎,
      // where the danger guard lives.
      if (classifyStatement(statement) !== 'read') {
        set({ notice: 'refresh would re-run this statement — press ⏎ in the editor instead' });
        return;
      }
      const request = beginQuery(statement, 'refresh');
      set({ error: null });
      const r = await runQuery(active, statement, request.controller.signal);
      if (!settleQuery(request)) return;
      // The user may have navigated away (or run new SQL) while this was in
      // flight — a stale result must not overwrite the newer surface's grid.
      if (get().surface !== 'query' || get().statement !== statement) {
        set({ mode: 'normal', queryActivity: null });
        return;
      }
      if (!r.ok) {
        set({
          mode: 'normal',
          queryActivity: null,
          status: 'error',
          error: fromError(r.error),
        });
        return;
      }
      set((s) => ({
        mode: 'normal',
        queryActivity: null,
        result: r.value.result,
        total: r.value.result.rows.length,
        queryElapsedMs: r.value.elapsedMs,
        gridRow: Math.min(s.gridRow, Math.max(0, r.value.result.rows.length - 1)),
        gridCol: Math.min(s.gridCol, Math.max(0, r.value.result.columns.length - 1)),
      }));
    },

    cancelQuery,

    historyPrev: () => {
      const { history, historyIndex } = get();
      if (history.length === 0) return;
      const idx =
        historyIndex === null
          ? history.length - 1
          : Math.max(0, historyIndex - 1);
      const text = history[idx] ?? '';
      set({ ...draftReplacement(text), historyIndex: idx });
    },

    historyNext: () => {
      const { history, historyIndex } = get();
      if (historyIndex === null) return;
      if (historyIndex >= history.length - 1) {
        set({ ...draftReplacement('', 0), historyIndex: null });
        return;
      }
      const idx = historyIndex + 1;
      const text = history[idx] ?? '';
      set({ ...draftReplacement(text), historyIndex: idx });
    },

    moveCompletion: (delta) => {
      set((s) => ({
        completionIndex: s.completions.length === 0
          ? 0
          : (s.completionIndex + delta + s.completions.length) % s.completions.length,
      }));
    },

    dismissCompletions: () => {
      set({ completions: [], completionIndex: 0 });
    },

    acceptCompletion: (index) => {
      const { queryText, editorCaret, completions, completionIndex } = get();
      const candidate = completions[index ?? completionIndex];
      if (!candidate) return;
      // Replace the partial identifier ending AT the caret, leaving the rest of
      // the (possibly multi-line) text untouched; seat the caret after the word.
      const head = queryText.slice(0, editorCaret);
      const tail = queryText.slice(editorCaret);
      const word = head.match(/[A-Za-z_][A-Za-z0-9_]*$/)?.[0] ?? '';
      const newHead = head.slice(0, head.length - word.length) + candidate.value;
      const next = newHead + tail;
      set(draftReplacement(next, newHead.length, completionsFor(next, newHead.length)));
    },

    beginNl: () => {
      if (!generator) {
        set({ assistantError: 'configure an LLM provider to enable AI (NL→SQL)' });
        return;
      }
      if (!get().catalog) void buildCatalog();
      set({
        mode: 'nl',
        referencePicker: null,
        assistantClarification: null,
        focus: 'editor',
        editorExpanded: true,
        error: null,
        assistantError: null,
      });
    },

    cancelAssistant: () => {
      const activeGeneration = generationAbort;
      generationAbort = null;
      activeGeneration?.abort();
      const { mode, referencePicker, assistantClarification } = get();
      const clarifying = referencePicker !== null && assistantClarification !== null;
      if (mode === 'nl' || mode === 'generating' || clarifying) {
        set({
          mode: 'normal',
          ...(clarifying ? { referencePicker: null, assistantClarification: null } : {}),
          ...(activeGeneration ? { notice: 'AI generation cancelled' } : {}),
        });
      }
    },

    generateFromNl: async (prompt) => {
      const nl = prompt.trim();
      if (!generator || !nl) {
        set({ mode: 'normal' });
        return;
      }
      await runGeneration(nl, [], true);
    },

    applyAssistantReference: async (choice: ReferenceChoice) => {
      const clarification = get().assistantClarification;
      const need = clarification?.needs[clarification.index];
      if (!clarification || !need) return;
      const selected = new Map(choice.values.map((value) => [value.column, value.value]));
      const resolved: ResolvedAssistantInput = {
        table: objectRefKey(choice.relation.from),
        columns: choice.relation.columns,
        values: choice.relation.columns.map((column) => providerValue(selected.get(column) ?? null)),
      };
      const resolvedInputs = [...clarification.resolvedInputs, resolved];
      const nextIndex = clarification.index + 1;
      const nextNeed = clarification.needs[nextIndex];
      if (nextNeed) {
        const relation = relationForInputNeed(nextNeed, [
          ...(get().catalog?.relations ?? []),
          ...get().structureRelations,
        ]);
        if (!relation) {
          set({
            assistantClarification: null,
            assistantError: nextNeed.question,
          });
          return;
        }
        set({
          assistantClarification: {
            ...clarification,
            index: nextIndex,
            resolvedInputs,
          },
        });
        await get().openReferencePicker(
          assistantReferenceRequest(nextNeed.question),
          relation,
        );
        return;
      }
      set({ assistantClarification: null });
      await runGeneration(clarification.prompt, resolvedInputs, false);
    },

    repairFailedQuery: async () => {
      const { queryFailure } = get();
      if (!generator || !queryFailure) return;
      generationAbort?.abort();
      const controller = new AbortController();
      generationAbort = controller;
      set({ mode: 'generating', assistantError: null, notice: null });
      if (!get().catalog) await buildCatalog();
      if (generationAbort !== controller) return;
      const relevance = `${queryFailure.statement}\n${queryFailure.databaseError}`;
      const schema: SchemaContext = (() => {
        const cat = get().catalog;
        return cat ? schemaContextFor(cat, null, relevance) : { tables: [] };
      })();
      const profile = activeProfile();
      const dialect = profile ? dialectLabel(profile.driver) : 'SQL';
      const r = await generateSql(
        generator,
        {
          task: {
            kind: 'repair',
            statement: queryFailure.statement,
            databaseError: queryFailure.databaseError,
          },
          schema,
          dialect,
        },
        {
          signal: controller.signal,
          ...(schema.omitted ? { lookup: resolveTables } : {}),
        },
      );
      if (generationAbort !== controller) return;
      generationAbort = null;
      if (!r.ok) {
        set({ mode: 'normal', assistantError: r.error.message });
        return;
      }
      if (isInputRequest(r.value)) {
        set({ mode: 'normal', assistantError: 'repair unexpectedly requested user input' });
        return;
      }
      set({
        mode: 'normal',
        ...draftReplacement(r.value.sql),
        assistantExplanation: r.value.explanation,
        assistantKind: r.value.kind,
        focus: 'editor',
        editorExpanded: true,
      });
    },
  };

  return { actions, buildCatalog };
};
