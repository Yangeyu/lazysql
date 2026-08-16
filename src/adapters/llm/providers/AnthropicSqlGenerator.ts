/**
 * SqlGenerator backed by Claude via the official @anthropic-ai/sdk. Uses strict
 * tool use to force a typed { sql, explanation } result — no fragile parsing of
 * free-form text. One of several adapters behind the SqlGenerator port; the
 * provider is chosen by createSqlGenerator. (DIP — docs/ARCHITECTURE.md §5.1)
 *
 * The provider factory injects the API key and optional model override; this
 * adapter owns only the Claude default when no model is supplied.
 */

import Anthropic from '@anthropic-ai/sdk';
import type {
  SqlGenerator,
  SqlDraftInput,
  SqlDraftOutcome,
} from '../../../application/ports/SqlGenerator.ts';
import {
  buildSystemPrompt,
  buildUserPrompt,
  parseRequestedInput,
  parseRequestedTables,
  REQUEST_INPUT_DESCRIPTION,
  REQUEST_INPUT_PARAMETERS,
  REQUEST_TABLES_DESCRIPTION,
  REQUEST_TABLES_PARAMETERS,
} from '../prompt.ts';
import { cleanGeneratedSql } from '../sqlText.ts';

const DEFAULT_MODEL = 'claude-opus-4-8';

const EMIT_SQL_TOOL = {
  name: 'emit_sql',
  description: 'Return the generated SQL and a brief explanation.',
  strict: true,
  input_schema: {
    type: 'object' as const,
    properties: {
      sql: { type: 'string', description: 'The SQL statement.' },
      explanation: {
        type: 'string',
        description: 'One or two sentences on what it does.',
      },
    },
    required: ['sql', 'explanation'],
    additionalProperties: false,
  },
};

const REQUEST_TABLES_TOOL = {
  name: 'request_tables',
  description: REQUEST_TABLES_DESCRIPTION,
  input_schema: REQUEST_TABLES_PARAMETERS,
};

const REQUEST_INPUT_TOOL = {
  name: 'request_input',
  description: REQUEST_INPUT_DESCRIPTION,
  input_schema: REQUEST_INPUT_PARAMETERS,
};

export class AnthropicSqlGenerator implements SqlGenerator {
  /** Stable id for diagnostics / provider selection. */
  readonly provider = 'anthropic';
  readonly model: string;
  private readonly client: Anthropic;

  constructor(opts: { readonly apiKey: string; readonly model?: string }) {
    this.client = new Anthropic({ apiKey: opts.apiKey });
    this.model = opts.model ?? DEFAULT_MODEL;
  }

  async generate(input: SqlDraftInput, signal?: AbortSignal): Promise<SqlDraftOutcome> {
    const response = await this.client.messages.create({
      model: this.model,
      max_tokens: 2000,
      system: buildSystemPrompt(input),
      tools: [
        EMIT_SQL_TOOL,
        ...(input.canRequestTables ? [REQUEST_TABLES_TOOL] : []),
        ...(input.canRequestInput ? [REQUEST_INPUT_TOOL] : []),
      ],
      // With one tool, name it; with two, `any` still forces a tool call but
      // leaves the choice — naming one would defeat offering the other.
      tool_choice: input.canRequestTables || input.canRequestInput
        ? { type: 'any' }
        : { type: 'tool', name: 'emit_sql' },
      messages: [{ role: 'user', content: buildUserPrompt(input) }],
    }, { signal });

    const block = response.content.find((b) => b.type === 'tool_use');
    if (!block || block.type !== 'tool_use') {
      throw new Error('model did not return SQL');
    }
    if (block.name === 'request_tables') {
      const needTables = input.canRequestTables
        ? parseRequestedTables(block.input)
        : [];
      if (needTables.length > 0) return { needTables };
      throw new Error('model asked for tables instead of returning SQL');
    }
    if (block.name === 'request_input') {
      const needInput = input.canRequestInput ? parseRequestedInput(block.input) : [];
      if (needInput.length > 0) return { needInput };
      throw new Error('model asked for input instead of returning SQL');
    }
    const out = block.input as { sql?: string; explanation?: string };
    const sql = out.sql ? cleanGeneratedSql(out.sql) : '';
    if (!sql) throw new Error('model returned an empty SQL statement');
    return { sql, explanation: out.explanation ?? '' };
  }
}
