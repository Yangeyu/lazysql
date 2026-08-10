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
  GenerateInput,
  GeneratedSql,
} from '../../../application/ports/SqlGenerator.ts';
import { buildSystemPrompt, buildUserPrompt } from '../prompt.ts';
import { cleanGeneratedSql } from '../sqlText.ts';

const DEFAULT_MODEL = 'claude-opus-4-8';

export class AnthropicSqlGenerator implements SqlGenerator {
  /** Stable id for diagnostics / provider selection. */
  readonly provider = 'anthropic';
  readonly model: string;
  private readonly client: Anthropic;

  constructor(opts: { readonly apiKey: string; readonly model?: string }) {
    this.client = new Anthropic({ apiKey: opts.apiKey });
    this.model = opts.model ?? DEFAULT_MODEL;
  }

  async generate(input: GenerateInput, signal?: AbortSignal): Promise<GeneratedSql> {
    const response = await this.client.messages.create({
      model: this.model,
      max_tokens: 2000,
      system: buildSystemPrompt(input.dialect),
      tools: [
        {
          name: 'emit_sql',
          description: 'Return the generated SQL and a brief explanation.',
          strict: true,
          input_schema: {
            type: 'object',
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
        },
      ],
      tool_choice: { type: 'tool', name: 'emit_sql' },
      messages: [{ role: 'user', content: buildUserPrompt(input) }],
    }, { signal });

    const block = response.content.find((b) => b.type === 'tool_use');
    if (!block || block.type !== 'tool_use') {
      throw new Error('model did not return SQL');
    }
    const out = block.input as { sql?: string; explanation?: string };
    const sql = out.sql ? cleanGeneratedSql(out.sql) : '';
    if (!sql) throw new Error('model returned an empty SQL statement');
    return { sql, explanation: out.explanation ?? '' };
  }
}
