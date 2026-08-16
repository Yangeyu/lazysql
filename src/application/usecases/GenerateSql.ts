/**
 * Use case: generate SQL from natural language, then classify it. Pure
 * orchestration over the SqlGenerator port — it returns the SQL, the model's
 * explanation, and a read/write/DDL classification so the UI can require review
 * (and warn loudly) before anything runs. It NEVER executes. (§5.2)
 *
 * When the caller supplies `lookup`, the generator may answer "I need tables you
 * did not show me" instead of guessing; this use case resolves those tables and
 * asks once more. Exactly once: the retry is told no further request will be
 * served, so a model that cannot be satisfied still returns its best SQL rather
 * than looping. Latency is the reason for the cap — in a TUI a second round trip
 * is already noticeable, and a third is a hang.
 */

import type {
  SqlGenerator,
  SqlDraftInput,
  SchemaFragment,
  InputRequest,
} from '../ports/SqlGenerator.ts';
import { isInputRequest, isTableRequest } from '../ports/SqlGenerator.ts';
import {
  classifyStatement,
  type StatementKind,
} from '../../domain/query/classify.ts';
import { ok, err, type Result } from '../../shared/Result.ts';

export interface GeneratedQuery {
  readonly sql: string;
  readonly explanation: string;
  readonly kind: StatementKind;
}

export type GenerateSqlOutcome = GeneratedQuery | InputRequest;

export interface GenerateOptions {
  readonly signal?: AbortSignal;
  /**
   * Resolve tables the model asked for into schema entries. Names arrive as the
   * model wrote them (qualified or bare); anything it cannot resolve is simply
   * absent from the result, which the retry then reports as still missing.
   * Omit to disable asking entirely.
   */
  readonly lookup?: (
    names: readonly string[],
  ) => Promise<SchemaFragment>;
}

const relationKey = (relation: NonNullable<SchemaFragment['relations']>[number]): string =>
  [
    relation.from,
    relation.columns.join('\u0000'),
    relation.to,
    relation.refColumns.join('\u0000'),
  ].join('\u0001');

/** Merge the resolved fragment in, dropping duplicates, and re-state what is
 *  still missing so the second attempt is not told the gap has closed. */
const withTables = (
  input: SqlDraftInput,
  extra: SchemaFragment,
): SqlDraftInput => {
  const present = new Set(input.schema.tables.map((t) => t.name));
  const added = extra.tables.filter((t) => !present.has(t.name));
  const tableNames = new Set([...present, ...added.map((table) => table.name)]);
  const relations = [
    ...(input.schema.relations ?? []),
    ...(extra.relations ?? []),
  ].filter((relation) => tableNames.has(relation.from) && tableNames.has(relation.to));
  const uniqueRelations = [
    ...new Map(relations.map((relation) => [relationKey(relation), relation])).values(),
  ];
  const omitted = input.schema.omitted;
  const addedNames = new Set(added.map((table) => table.name));
  const omittedNames = omitted?.names?.filter((name) => !addedNames.has(name));
  return {
    ...input,
    canRequestTables: false,
    schema: {
      tables: [...input.schema.tables, ...added],
      ...(uniqueRelations.length > 0 ? { relations: uniqueRelations } : {}),
      ...(omitted && omitted.tableCount > added.length
        ? {
            omitted: {
              tableCount: omitted.tableCount - added.length,
              schemas: omitted.schemas,
              ...(omittedNames && omittedNames.length > 0 ? { names: omittedNames } : {}),
            },
          }
        : {}),
    },
  };
};

export const generateSql = async (
  generator: SqlGenerator,
  input: SqlDraftInput,
  options: GenerateOptions = {},
): Promise<Result<GenerateSqlOutcome, Error>> => {
  const { signal, lookup } = options;
  try {
    const first = await generator.generate(
      { ...input, canRequestTables: lookup !== undefined },
      signal,
    );
    const out = isTableRequest(first)
      ? await generator.generate(
          withTables(
            input,
            lookup ? await lookup(first.needTables) : { tables: [] },
          ),
          signal,
        )
      : first;
    if (isTableRequest(out)) {
      // The retry had asking switched off, so this is a misbehaving generator
      // rather than an unmet need — failing beats returning an empty draft.
      return err(new Error('the model asked for tables again instead of answering'));
    }
    if (isInputRequest(out)) return ok(out);
    return ok({
      sql: out.sql.trim(),
      explanation: out.explanation,
      kind: classifyStatement(out.sql),
    });
  } catch (e) {
    return err(e instanceof Error ? e : new Error(String(e)));
  }
};
