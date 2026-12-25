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
  /** What happens when an INSERT omits the column. Present when the source can
   * declare it; providers use this instead of guessing from PK/nullability. */
  readonly insertBehavior?:
    | { readonly kind: 'required' }
    | { readonly kind: 'nullable' }
    | { readonly kind: 'default'; readonly expression?: string }
    | { readonly kind: 'generated'; readonly expression?: string };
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

export interface SchemaTable {
  /** Schema-qualified when a namespace is known (e.g. "sales.orders"), bare
   *  for schemaless sources — so a generator can emit a runnable, qualified
   *  reference instead of guessing the namespace. */
  readonly name: string;
  readonly columns: readonly ColumnFact[];
}

/** A resolved piece of schema. Follow-up lookup returns relations with columns;
 * otherwise a table recovered after the first model call would still lose the
 * foreign keys that made recovering it useful. */
export interface SchemaFragment {
  readonly tables: readonly SchemaTable[];
  /** Declared foreign keys whose two endpoints are included in `tables`.
   * Absent when the source cannot report them or declares none. */
  readonly relations?: readonly SchemaRelation[];
}

export interface SchemaContext extends SchemaFragment {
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

export type SqlDraftTask =
  | {
      readonly kind: 'generate';
      readonly prompt: string;
      /** The editor draft (possibly a fragment), or the SQL behind the grid
       *  when the draft is blank. Context for follow-ups, never instructions. */
      readonly currentSql?: string;
      /** The table the user is viewing, qualified when a namespace is known.
       *  A relevance hint only; the request may name another table. */
      readonly focus?: string;
      /** Parent keys the user explicitly selected after a prior clarification.
       * Values are data, not prompt text; providers must copy them into the SQL
       * for the named child columns and must not reinterpret the selection. */
      readonly resolvedInputs?: readonly {
        readonly table: string;
        readonly columns: readonly string[];
        readonly values: readonly (string | number | boolean | null)[];
      }[];
    }
  | {
      readonly kind: 'repair';
      /** The exact statement rejected by the database. */
      readonly statement: string;
      /** The database's diagnostic text, forwarded only after explicit consent. */
      readonly databaseError: string;
    };

/** One provider request for a reviewed SQL draft. Only an explicit repair
 *  pairs a failed statement with the database diagnostic. */
export interface SqlDraftInput {
  readonly task: SqlDraftTask;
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
  /** Whether the caller can present a parent-record selector. Offered only for
   * generation; repair must always return a statement or an error. */
  readonly canRequestInput?: boolean;
}

export interface GeneratedSql {
  readonly sql: string;
  readonly explanation: string;
}

/**
 * The generator declining to guess: the task needs tables it was not shown,
 * and it names them. Only ever returned when `SqlDraftInput.canRequestTables`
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

/** One or more declared FK values that cannot be chosen from schema alone. */
export interface ReferenceInputNeed {
  readonly table: string;
  readonly columns: readonly string[];
  readonly question: string;
}

export interface InputRequest {
  readonly needInput: readonly ReferenceInputNeed[];
}

export type SqlDraftOutcome = GeneratedSql | TableRequest | InputRequest;

export const isTableRequest = (o: SqlDraftOutcome): o is TableRequest =>
  'needTables' in o;

export const isInputRequest = (o: SqlDraftOutcome): o is InputRequest =>
  'needInput' in o;

export interface SqlGenerator {
  /** Generate one reviewed SQL draft, or — when the input allows it — ask for
   *  tables it was not shown or a declared parent row. `signal` cancels the
   *  provider request; implementations must not turn cancellation into a
   *  successful result. */
  generate(input: SqlDraftInput, signal?: AbortSignal): Promise<SqlDraftOutcome>;
}
