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

export interface SchemaContext {
  readonly tables: ReadonlyArray<{
    /** Schema-qualified when a namespace is known (e.g. "sales.orders"), bare
     *  for schemaless sources — so a generator can emit a runnable, qualified
     *  reference instead of guessing the namespace. */
    readonly name: string;
    readonly columns: readonly ColumnFact[];
  }>;
  /**
   * What did not fit the caller's context budget. Reported rather than silently
   * dropped, so the model can say a request needs something it was never shown
   * instead of inventing it. Absent when the whole schema was sent.
   */
  readonly omitted?: {
    readonly tableCount: number;
    /** Namespaces the omitted tables belong to, so the gap is locatable. */
    readonly schemas: readonly string[];
  };
}

export interface GenerateInput {
  readonly nl: string;
  readonly schema: SchemaContext;
  /** Human-readable dialect label, e.g. "PostgreSQL". */
  readonly dialect: string;
  /**
   * The table the user is currently viewing, qualified when a namespace is
   * known (e.g. "public.orders"). A hint, not a constraint: the model should
   * favour it when the request is ambiguous about which table, but may use any
   * table in `schema`. Absent when the user isn't on a table.
   */
  readonly focus?: string;
}

export interface GeneratedSql {
  readonly sql: string;
  readonly explanation: string;
}

export interface SqlGenerator {
  /** Generate one reviewed SQL draft. `signal` cancels the provider request;
   *  implementations must not turn cancellation into a successful result. */
  generate(input: GenerateInput, signal?: AbortSignal): Promise<GeneratedSql>;
}
