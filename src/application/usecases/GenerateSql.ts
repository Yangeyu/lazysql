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
  GenerateInput,
  SchemaContext,
} from '../ports/SqlGenerator.ts';
import { isTableRequest } from '../ports/SqlGenerator.ts';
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
  ) => Promise<SchemaContext['tables']>;
}

/** Merge the resolved tables in, dropping any already present, and re-state what
 *  is still missing so the second attempt is not told the gap has closed. */
const withTables = (
  input: GenerateInput,
  extra: SchemaContext['tables'],
): GenerateInput => {
  const present = new Set(input.schema.tables.map((t) => t.name));
  const added = extra.filter((t) => !present.has(t.name));
  const omitted = input.schema.omitted;
  return {
    ...input,
    canRequestTables: false,
    schema: {
      tables: [...input.schema.tables, ...added],
      // The first attempt's edges still hold. Edges of the newly added tables
      // are NOT known here — `lookup` resolves columns, not keys — so a table
      // fetched on request arrives without its declared keys and is joined the
      // way it would have been before any of this existed.
      ...(input.schema.relations ? { relations: input.schema.relations } : {}),
      ...(omitted && omitted.tableCount > added.length
        ? {
            omitted: {
              tableCount: omitted.tableCount - added.length,
              schemas: omitted.schemas,
            },
          }
        : {}),
    },
  };
};

export const generateSql = async (
  generator: SqlGenerator,
  input: GenerateInput,
  options: GenerateOptions = {},
): Promise<Result<GeneratedQuery, Error>> => {
  const { signal, lookup } = options;
  // A repair has a concrete statement in hand — asking for more tables cannot
  // serve it, so the follow-up is off for `fix` inputs even when a lookup is
  // offered (the offer is meaningless there, and a generator that asks anyway
  // would stall a repair the user is already waiting on).
  const canAsk = lookup !== undefined && input.fix === undefined;
  try {
    const first = await generator.generate(
      { ...input, canRequestTables: canAsk },
      signal,
    );
    const out = isTableRequest(first)
      ? await generator.generate(
          withTables(input, lookup ? await lookup(first.needTables) : []),
          signal,
        )
      : first;
    if (isTableRequest(out)) {
      // The retry had asking switched off, so this is a misbehaving generator
      // rather than an unmet need — failing beats returning an empty draft.
      return err(new Error('the model asked for tables again instead of answering'));
    }
    return ok({
      sql: out.sql.trim(),
      explanation: out.explanation,
      kind: classifyStatement(out.sql),
    });
  } catch (e) {
    return err(e instanceof Error ? e : new Error(String(e)));
  }
};
