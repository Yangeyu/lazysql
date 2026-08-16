import { test, expect } from 'bun:test';
import { OpenAiCompatibleSqlGenerator } from '../providers/OpenAiCompatibleSqlGenerator.ts';

test('forwards the cancellation signal to fetch', async () => {
  const originalFetch = globalThis.fetch;
  let received: AbortSignal | null | undefined;
  globalThis.fetch = (async (_input, init) => {
    received = init?.signal;
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              tool_calls: [
                {
                  function: {
                    arguments: JSON.stringify({ sql: 'SELECT 1', explanation: '' }),
                  },
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    const generator = new OpenAiCompatibleSqlGenerator({
      apiKey: 'test-key',
      baseURL: 'https://example.test/v1',
      model: 'test-model',
      provider: 'test',
    });
    const controller = new AbortController();

    await generator.generate(
      {
        task: { kind: 'generate', prompt: 'one row' },
        schema: { tables: [] },
        dialect: 'SQLite',
      },
      controller.signal,
    );

    expect(received).toBe(controller.signal);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a request_tables call becomes a TableRequest, and the tool is offered only when allowed', async () => {
  // The adapter must not offer a follow-up the caller cannot serve: a model that
  // asks when nobody is listening produces no SQL at all.
  const originalFetch = globalThis.fetch;
  let toolNames: string[] = [];
  globalThis.fetch = (async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as {
      tools: { function: { name: string } }[];
    };
    toolNames = body.tools.map((t) => t.function.name);
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              tool_calls: [
                {
                  function: {
                    name: 'request_tables',
                    arguments: JSON.stringify({ tables: ['vendor.invoices', ''] }),
                  },
                },
              ],
            },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    const generator = new OpenAiCompatibleSqlGenerator({
      apiKey: 'test-key',
      baseURL: 'https://example.test/v1',
      model: 'test-model',
      provider: 'test',
    });
    const base = {
      task: { kind: 'generate' as const, prompt: 'invoices total' },
      schema: { tables: [] },
      dialect: 'SQLite',
    };

    const asked = await generator.generate({ ...base, canRequestTables: true });
    expect(toolNames).toEqual(['emit_sql', 'request_tables']);
    expect(asked).toEqual({ needTables: ['vendor.invoices'] }); // the blank is dropped

    // Not allowed to ask → only the SQL tool is sent, so the same reply is a
    // protocol violation rather than a request.
    await expect(generator.generate(base)).rejects.toThrow();
    expect(toolNames).toEqual(['emit_sql']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a request_input call becomes a structured parent-record request', async () => {
  const originalFetch = globalThis.fetch;
  let toolNames: string[] = [];
  globalThis.fetch = (async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as {
      tools: { function: { name: string } }[];
    };
    toolNames = body.tools.map((tool) => tool.function.name);
    return new Response(JSON.stringify({
      choices: [{
        message: {
          tool_calls: [{
            function: {
              name: 'request_input',
              arguments: JSON.stringify({
                fields: [{
                  table: 'public.account',
                  columns: ['user_id'],
                  question: 'Which user should own it?',
                }],
              }),
            },
          }],
        },
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  try {
    const generator = new OpenAiCompatibleSqlGenerator({
      apiKey: 'test-key',
      baseURL: 'https://example.test/v1',
      model: 'test-model',
      provider: 'test',
    });
    const outcome = await generator.generate({
      task: { kind: 'generate', prompt: 'create an account' },
      schema: { tables: [] },
      dialect: 'PostgreSQL',
      canRequestInput: true,
    });

    expect(toolNames).toEqual(['emit_sql', 'request_input']);
    expect(outcome).toEqual({
      needInput: [{
        table: 'public.account',
        columns: ['user_id'],
        question: 'Which user should own it?',
      }],
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
