/**
 * Outbound port: turn natural language + schema context into SQL. This IS the
 * provider abstraction. Concrete provider selection and defaults belong to the
 * adapter factory; the application never imports an LLM SDK. (DIP —
 * docs/ARCHITECTURE.md §5.1)
 */

/**
 * What a generator needs to know about one column to write correct SQL. A
 * projection of the source's own column definition, deliberately NOT the domain
 * type: it carries only facts that change the generated statement, so the prompt
 * doesn't drift when the schema model grows.
 */
export interface ColumnFact {
  readonly name: string;
  /** Source-declared type, verbatim (e.g. "uuid", "timestamp with time zone"). */
  readonly type: string;
  readonly nullable: boolean;
  readonly primaryKey: boolean;
  /** Allowed values for an enum-typed column, in declared order — the model
   *  cannot guess these (they are often domain words, in any language). */
  readonly enumValues?: readonly string[];
}

/**
 * One declared foreign key, in the same names `SchemaContext.tables` uses, so a
 * generator can match an edge to a table without re-deriving anything.
 * `columns[i]` references `refColumns[i]`.
 *
 * Without these, which columns join two tables is inferred from their NAMES —
 * often correctly, since schemas are usually named to be read. The source
 * already declared the answer, so passing it makes the inference unnecessary
 * rather than merely likely to succeed.
 */
export interface SchemaRelation {
  readonly from: string;
  readonly columns: readonly string[];
  readonly to: string;
  readonly refColumns: readonly string[];
}

export interface SchemaContext {
  readonly tables: ReadonlyArray<{
    /** Schema-qualified when a namespace is known (e.g. "sales.orders"), bare
     *  for schemaless sources — so a generator can emit a runnable, qualified
     *  reference instead of guessing the namespace. */
    readonly name: string;
    readonly columns: readonly ColumnFact[];
  }>;
  /**
   * Declared foreign keys among `tables` — only edges with BOTH ends present,
   * since one pointing at a table the model cannot see names a join it cannot
   * write. Absent when the source cannot report keys or declares none, which is
   * ordinary: plenty of production schemas declare none. A generator must treat
   * the list as evidence, never as the set of legal joins.
   */
  readonly relations?: readonly SchemaRelation[];
  /**
   * What did not fit the caller's context budget. Reported rather than silently
   * dropped, so the model can say a request needs something it was never shown
   * instead of inventing it. Absent when the whole schema was sent.
   */
  readonly omitted?: {
    readonly tableCount: number;
    /** Namespaces the omitted tables belong to, so the gap is locatable. */
    readonly schemas: readonly string[];
    /**
     * Names of the omitted tables — no columns, which is what made them
     * expensive. A generator allowed to ask for one can then name a table that
     * EXISTS: told only a count, it guesses a plausible name and the request
     * resolves to nothing. May be truncated on a very large schema.
     */
    readonly names?: readonly string[];
  };
}

export interface GenerateInput {
  readonly nl: string;
  readonly schema: SchemaContext;
  /** Human-readable dialect label, e.g. "PostgreSQL". */
  readonly dialect: string;
  /**
   * Whether the caller can serve a follow-up request for tables that were not
   * sent. Absent or false means it cannot, and the generator must answer with
   * SQL — offering the model a request it will never get an answer to would
   * turn a mediocre answer into no answer at all.
   */
  readonly canRequestTables?: boolean;
  /**
   * The table the user is currently viewing, qualified when a namespace is
   * known (e.g. "public.orders"). A hint, not a constraint: the model should
   * favour it when the request is ambiguous about which table, but may use any
   * table in `schema`. Absent when the user isn't on a table.
   */
  readonly focus?: string;
  /**
   * A statement that failed to run, and the database's error verbatim. The
   * model rewrites the statement so it keeps its intent and satisfies the
   * error — a repair, not a fresh generation. The error may contain data
   * values, so the caller only sets this after the user asked for a repair.
   * When set, the follow-up tool is disabled: a concrete statement in hand
   * takes precedence over asking for tables, which is a generation-path tool.
   */
  readonly fix?: { readonly sql: string; readonly error: string };
}

export interface GeneratedSql {
  readonly sql: string;
  readonly explanation: string;
}

/**
 * The generator declining to guess: the request needs tables it was not shown,
 * and it names them. Only ever returned when `GenerateInput.canRequestTables`
 * said the caller can answer.
 *
 * This exists because the schema context is a bet on relevance. When the bet
 * misses, the measured failure is not a hallucinated table — it is a plausible
 * substitute built from the tables that WERE sent, with the assumption buried in
 * the explanation. Asking is the only way to tell that case from a real answer.
 */
export interface TableRequest {
  readonly needTables: readonly string[];
}

export type GenerateOutcome = GeneratedSql | TableRequest;

export const isTableRequest = (o: GenerateOutcome): o is TableRequest =>
  'needTables' in o;

export interface SqlGenerator {
  /** Generate one reviewed SQL draft, or — when the input allows it — ask for
   *  tables it was not shown. `signal` cancels the provider request;
   *  implementations must not turn cancellation into a successful result. */
  generate(input: GenerateInput, signal?: AbortSignal): Promise<GenerateOutcome>;
}
