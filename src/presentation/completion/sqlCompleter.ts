/**
 * Schema-aware SQL completion — a pure, tokenizer-based engine (no parser, so it
 * stays robust on the half-written SQL you get while typing). Given the text up
 * to the cursor and (optionally) a catalog, it returns the partial word and
 * ranked candidates chosen by what precedes the cursor:
 *   - a dotted qualifier `x.` → `schema.` lists that schema's tables; `table.` /
 *     `alias.` lists that relation's columns; `schema.table.` lists its columns
 *   - after FROM/JOIN/UPDATE/INTO/TABLE → table names + schema names
 *   - after SCHEMA/DATABASE → schema names
 *   - after CREATE/DROP/ALTER → object kinds (TABLE/VIEW/INDEX…) + table names
 *   - after SELECT/WHERE/AND/ON/, → columns of the referenced tables + keywords
 *   - at the start of a statement → leading verbs (SELECT/INSERT/CREATE/DROP…)
 *   - otherwise, while an identifier is being typed → keywords + table names
 *
 * Keyword completion does NOT need a catalog: pass `null` (e.g. before schema
 * introspection finishes) and keywords still complete; schema/table/column
 * candidates join in once the catalog is available. The vocabulary is
 * shared ANSI/standard SQL set; dialect-specific words flow through the optional
 * SqlVocabulary capability backed by the active Dialect strategy.
 */

import type { ColumnDef, Relation } from '../../domain/datasource/schema.ts';

export interface SchemaCatalog {
  /** Dialect words supplied by the source's SqlVocabulary capability. */
  readonly keywords?: readonly string[];
  /** Schema/namespace names (e.g. public, mastra). Empty for schemaless sources. */
  readonly schemas: string[];
  /** Every table name (bare), across schemas — for unqualified completion. */
  readonly tables: string[];
  /** schema → its table names, for `schema.` qualified completion. */
  readonly tablesBySchema: Readonly<Record<string, string[]>>;
  /** Columns keyed by BOTH "schema.table" AND bare "table", so a qualified or an
   *  unqualified reference both resolve. The qualified key is the de-collided
   *  source of truth; the bare key is a best-effort fallback (first schema wins
   *  when a name repeats across schemas).
   *
   *  Holds whole `ColumnDef`s, not just names: completion reads the names off
   *  them, while the NL→SQL schema context needs the type / nullability /
   *  primary-key / enum facts that the same describe() already returned. */
  readonly columnsByTable: Readonly<Record<string, readonly ColumnDef[]>>;
  /** Declared foreign keys, when the source can report them — the edges the
   *  NL→SQL schema context walks to decide which tables are relevant to the
   *  table in view. Empty when the source has no such capability; completion
   *  itself does not use them. */
  readonly relations: readonly Relation[];
}

export interface Completion {
  /** The partial identifier under the cursor (may be empty). */
  readonly word: string;
  readonly candidates: readonly CompletionCandidate[];
}

export type CompletionKind = 'keyword' | 'schema' | 'table' | 'column';

export interface CompletionCandidate {
  readonly value: string;
  readonly kind: CompletionKind;
}

interface CandidateGroup {
  readonly kind: CompletionKind;
  readonly values: readonly string[];
}

// ── vocabulary (grouped for maintenance; the union is what gets ranked) ──
const DML_VERBS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'WITH'];
const DDL_VERBS = ['CREATE', 'ALTER', 'DROP', 'TRUNCATE'];
// The objects a CREATE/DROP/ALTER acts on directly — kept short so the common
// kinds all survive the candidate cap. (COLUMN/CONSTRAINT live in CLAUSES: they
// belong to `ALTER … ADD`, not the verb-object slot.)
const OBJECT_KINDS = [
  'TABLE', 'VIEW', 'INDEX', 'SCHEMA', 'DATABASE', 'SEQUENCE', 'TRIGGER',
];
const CLAUSES = [
  'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS',
  'ON', 'USING', 'GROUP', 'ORDER', 'BY', 'HAVING', 'LIMIT', 'OFFSET', 'UNION',
  'INTERSECT', 'EXCEPT', 'INTO', 'VALUES', 'SET', 'AS', 'DISTINCT', 'ALL',
  'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'IF', 'EXISTS', 'CASCADE', 'RESTRICT',
  'PRIMARY', 'KEY', 'FOREIGN', 'REFERENCES', 'UNIQUE', 'CHECK', 'DEFAULT',
  'NOT', 'NULL', 'ADD', 'COLUMN', 'CONSTRAINT', 'AND', 'OR', 'IN', 'LIKE',
  'BETWEEN', 'IS', 'ASC', 'DESC',
];
const FUNCTIONS = [
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'COALESCE', 'NULLIF', 'CAST', 'LENGTH',
  'LOWER', 'UPPER', 'ROUND', 'ABS', 'NOW',
];

/** Verbs a statement can start with — ranked first on an empty editor so the
 *  most useful next tokens (SELECT/INSERT/CREATE/DROP…) lead. */
const LEADING = [...DML_VERBS, ...DDL_VERBS];
const KEYWORDS = [
  ...DML_VERBS, ...DDL_VERBS, ...OBJECT_KINDS, ...CLAUSES, ...FUNCTIONS,
];
const KEYWORD_SET = new Set(KEYWORDS);

// ── contexts: the preceding keyword that selects what to suggest ──
const TABLE_CTX = new Set(['FROM', 'JOIN', 'INTO', 'UPDATE', 'TABLE', 'TRUNCATE']);
const SCHEMA_CTX = new Set(['SCHEMA', 'DATABASE']);
const DDL_OBJECT_CTX = new Set(['CREATE', 'DROP', 'ALTER']);
const COLUMN_CTX = new Set([
  'SELECT', 'WHERE', 'AND', 'OR', 'ON', 'SET', 'HAVING', 'BY', 'DISTINCT', 'IN',
  'VALUES',
]);

const WORD_AT_END = /([A-Za-z_][A-Za-z0-9_]*)$/;
// A dotted reference ending at the cursor: the qualifier path (may itself contain
// dots, e.g. `schema.table`) and the partial identifier after the final dot.
const QUALIFIED_AT_END = /([A-Za-z_][A-Za-z0-9_.]*)\.([A-Za-z_][A-Za-z0-9_]*)?$/;
const TOKEN = /[A-Za-z_][A-Za-z0-9_]*|[(),]/g;
// FROM/JOIN <schema.>table [AS] alias — the relation references in scope.
const FROM_RELATION = /\b(?:FROM|JOIN)\s+([A-Za-z_][A-Za-z0-9_.]*)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/gi;

const isKeyword = (w: string): boolean => KEYWORD_SET.has(w.toUpperCase());

/** The columnsByTable key for a FROM ref (`schema.table` or `table`): prefer the
 *  ref as-is (de-collided qualified key), else its bare table part. Null if the
 *  relation has no known columns. */
const columnKeyFor = (
  ref: string,
  columnsByTable: SchemaCatalog['columnsByTable'],
): string | null => {
  if (columnsByTable[ref]) return ref;
  const bare = ref.includes('.') ? ref.slice(ref.lastIndexOf('.') + 1) : ref;
  return columnsByTable[bare] ? bare : null;
};

/** Candidate names for a relation key — completion ranks names, the catalog
 *  stores definitions. */
const columnNames = (cat: SchemaCatalog, key: string): string[] =>
  (cat.columnsByTable[key] ?? []).map((c) => c.name);

/** Relations named in FROM/JOIN: each one's column-key plus any alias. Drives
 *  both column scoping and `alias.`/`table.` column completion. */
const fromRelations = (
  text: string,
  columnsByTable: SchemaCatalog['columnsByTable'],
): { key: string; alias?: string }[] => {
  const rels: { key: string; alias?: string }[] = [];
  const re = new RegExp(FROM_RELATION.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const key = columnKeyFor(m[1]!, columnsByTable);
    if (!key) continue;
    const alias = m[2] && !isKeyword(m[2]) ? m[2] : undefined;
    rels.push(alias ? { key, alias } : { key });
  }
  return rels;
};

/** Resolve `<path>.` to its candidates: `schema.` → that schema's tables;
 *  `table.` / `schema.table.` → that relation's columns; `alias.` → the aliased
 *  relation's columns. */
const qualifiedCandidates = (
  path: string,
  text: string,
  cat: SchemaCatalog,
): CandidateGroup => {
  // `schema.table.` (the path itself is dotted) → that relation's columns.
  if (path.includes('.')) {
    const key = columnKeyFor(path, cat.columnsByTable);
    return { kind: 'column', values: key ? columnNames(cat, key) : [] };
  }
  // A bare qualifier is a schema, a table, or an alias — tried in that order.
  const schemaHit = cat.schemas.find((s) => s.toLowerCase() === path.toLowerCase());
  if (schemaHit) return { kind: 'table', values: cat.tablesBySchema[schemaHit] ?? [] };
  if (cat.columnsByTable[path]) return { kind: 'column', values: columnNames(cat, path) };
  const aliased = fromRelations(text, cat.columnsByTable).find(
    (r) => r.alias?.toLowerCase() === path.toLowerCase(),
  );
  return { kind: 'column', values: aliased ? columnNames(cat, aliased.key) : [] };
};

const finish = (word: string, groups: readonly CandidateGroup[]): Completion => {
  const prefix = word.toLowerCase();
  const rank = (group: CandidateGroup): CompletionCandidate[] => {
    const list = group.values;
    const sorted = [...new Set(list)].sort((a, b) =>
      a.toLowerCase().localeCompare(b.toLowerCase()),
    );
    const values = prefix
      ? sorted.filter(
          (c) => c.toLowerCase().startsWith(prefix) && c.toLowerCase() !== prefix,
        )
      : sorted;
    return values.map((value) => ({ value, kind: group.kind }));
  };
  const candidates = groups.flatMap(rank);
  const seen = new Set<string>();
  return {
    word,
    candidates: candidates.filter((candidate) => {
      const key = candidate.value.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 8),
  };
};

const EMPTY: SchemaCatalog = {
  keywords: [],
  schemas: [],
  tables: [],
  tablesBySchema: {},
  columnsByTable: {},
  relations: [],
};

/**
 * Candidates for the cursor at `caret` in `text` (defaults to end-of-text). The
 * qualifier / partial word / preceding-keyword context come from the text BEFORE
 * the caret, but relation references (FROM/JOIN, for column scoping and alias
 * resolution) are scanned across the WHOLE statement — so `SELECT u.<col> FROM t u`
 * resolves `u` even though its FROM clause sits after the cursor. For a WHERE
 * fragment, pass the implicit relation's columns instead of scanning all tables.
 */
export const complete = (
  text: string,
  catalog: SchemaCatalog | null,
  caret: number = text.length,
  implicitColumns?: readonly { readonly name: string }[],
): Completion => {
  const cat = catalog ?? EMPTY;
  const head = text.slice(0, caret);

  // 1) A dotted qualifier wins — it pins the candidate kind precisely.
  const q = head.match(QUALIFIED_AT_END);
  if (q) {
    return finish(q[2] ?? '', [qualifiedCandidates(q[1]!, text, cat)]);
  }

  // 2) Unqualified: pick the group by the preceding keyword.
  const word = head.match(WORD_AT_END)?.[1] ?? '';
  const before = head.slice(0, head.length - word.length);
  const tokens = before.toUpperCase().match(TOKEN) ?? [];
  const last = tokens[tokens.length - 1];

  const keywordGroup: CandidateGroup = {
    kind: 'keyword',
    values: [...KEYWORDS, ...(cat.keywords ?? [])],
  };
  const trailingContext = head
    .match(/([A-Za-z_][A-Za-z0-9_]*|[(),])\s*$/)?.[1]
    ?.toUpperCase();
  const explicitEmptyPrefixContext = trailingContext !== undefined && (
    SCHEMA_CTX.has(trailingContext)
    || TABLE_CTX.has(trailingContext)
    || DDL_OBJECT_CTX.has(trailingContext)
    || COLUMN_CTX.has(trailingContext)
    || trailingContext === ','
    || trailingContext === '('
  );
  // Empty-prefix lists are useful only where the preceding SQL token explicitly
  // asks for a relation/column/object (and on a truly blank editor). After a
  // value, number, closing paren, or terminator, a generic keyword list is not a
  // completion — it masks the fact that Enter should execute the finished SQL.
  if (word === '' && head.trim() !== '' && !explicitEmptyPrefixContext) {
    return { word, candidates: [] };
  }
  let groups: CandidateGroup[];
  if (last && SCHEMA_CTX.has(last)) {
    groups = [{ kind: 'schema', values: cat.schemas }];
  } else if (last && TABLE_CTX.has(last)) {
    // A table OR a schema can follow FROM/JOIN/… — offer both.
    groups = [
      { kind: 'table', values: cat.tables },
      { kind: 'schema', values: cat.schemas },
    ];
  } else if (last && DDL_OBJECT_CTX.has(last)) {
    groups = [
      { kind: 'keyword', values: OBJECT_KINDS },
      { kind: 'table', values: cat.tables },
    ];
  } else if (last && (COLUMN_CTX.has(last) || last === ',' || last === '(')) {
    const rels = fromRelations(text, cat.columnsByTable);
    const scope = rels.length > 0 || implicitColumns ? rels.map((r) => r.key) : cat.tables;
    const columns = [
      ...(implicitColumns?.map((column) => column.name) ?? []),
      ...scope.flatMap((k) => columnNames(cat, k)),
    ];
    groups = [
      { kind: 'column', values: columns },
      keywordGroup,
    ];
  } else if (tokens.length === 0) {
    // Start of a statement: lead with the verbs a query can open with.
    groups = [
      { kind: 'keyword', values: LEADING },
      keywordGroup,
      { kind: 'table', values: cat.tables },
    ];
  } else {
    groups = [keywordGroup, { kind: 'table', values: cat.tables }];
  }
  return finish(word, groups);
};
