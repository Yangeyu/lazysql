/**
 * Store-level tests for NL→SQL and capability gating. The store reaches its
 * connection only through a fake ConnectionService (no DB, no API key): the
 * service opens a fake DataSource and the store connects to it on init().
 */

import { test, expect, mock } from 'bun:test';
import { createAppStore } from '../store.ts';
import { Capability, CapabilitySet } from '../../../domain/datasource/capabilities.ts';
import { ok } from '../../../shared/Result.ts';
import { QueryError } from '../../../domain/errors/errors.ts';
import { PostgresDialect } from '../../../adapters/datasource/sql/dialects/PostgresDialect.ts';
import type {
  Browsable,
  DataSource,
  DdlScriptable,
  EditPreviewable,
  Queryable,
  RelationIntrospectable,
  RowEditable,
  SchemaIntrospectable,
  WriteErrorExplainable,
} from '../../../domain/datasource/DataSource.ts';
import type { ResultSet } from '../../../domain/datasource/ResultSet.ts';
import type { ConnectionService } from '../../../application/ports/ConnectionService.ts';
import type { ConnectionProfile } from '../../../domain/connection/ConnectionProfile.ts';
import type { ObjectKind, ObjectRef } from '../../../domain/datasource/schema.ts';
import type { BrowseSpec, Filter } from '../../../domain/query/Query.ts';
import type { RowKey, RowPatch } from '../../../domain/datasource/edit.ts';
import type { SqlDraftInput, SqlGenerator } from '../../../application/ports/SqlGenerator.ts';
import type { Exporter } from '../../../application/ports/Exporter.ts';
import { SIDEBAR_STEP, SIDEBAR_MIN, SIDEBAR_MAX } from '../layout.ts';
import { errorShowing } from '../appError.ts';

const fakeSource: DataSource = {
  id: 'fake',
  connect: async () => ok(undefined),
  disconnect: async () => {},
  ping: async () => true,
  capabilities: () => new CapabilitySet([]),
};

const serviceFor = (profile: ConnectionProfile): ConnectionService => ({
  readPassword: async () => ok(null),
  list: async () => [profile],
  open: async () => ok(fakeSource),
  save: async () => {},
  remove: async () => {},
});

test('an AI-generated INSERT fills the editor for review and never executes', async () => {
  const generator: SqlGenerator = {
    generate: async () => ({
      sql: `INSERT INTO users (name) VALUES ('Admin')`,
      explanation: 'assumes the remaining columns use database defaults',
    }),
  };
  // The dialect ('SQLite') is now derived from the active profile's driver.
  const profile: ConnectionProfile = {
    id: 'x',
    name: 'X',
    driver: 'sqlite',
    options: {},
  };
  const store = createAppStore({
    connectionService: serviceFor(profile),
    generator,
    initial: profile,
  });
  await store.getState().init();

  await store.getState().generateFromNl('add an admin user');

  const s = store.getState();
  expect(s.queryText).toBe(`INSERT INTO users (name) VALUES ('Admin')`);
  expect(s.assistantExplanation).toBe('assumes the remaining columns use database defaults');
  expect(s.assistantKind).toBe('write'); // flagged destructive
  expect(s.mode).toBe('normal');
  expect(s.result).toBeNull(); // generation does NOT run the query (no result)
  expect(s.surface).toBe('browse'); // …and never flips the grid to a query surface
  expect(s.nlHistory).toEqual(['add an admin user']);
});

test('Ask AI pauses for a declared parent row, then resumes with the selected key', async () => {
  const account = { namespace: 'public', name: 'account', kind: 'table' as const };
  const user = { namespace: 'public', name: 'user', kind: 'table' as const };
  const relation = {
    from: account,
    columns: ['user_id'],
    to: user,
    refColumns: ['id'],
  };
  const accountColumns = [
    { name: 'id', dataType: 'text', nullable: false, isPrimaryKey: true, insertBehavior: { kind: 'required' as const } },
    { name: 'user_id', dataType: 'text', nullable: false, isPrimaryKey: false, insertBehavior: { kind: 'required' as const } },
  ];
  const userColumns = [
    { name: 'id', dataType: 'text', nullable: false, isPrimaryKey: true },
    { name: 'name', dataType: 'text', nullable: false, isPrimaryKey: false },
  ];
  let executed = 0;
  const source = {
    id: 'clarify',
    connect: async () => ok(undefined),
    disconnect: async () => {},
    ping: async () => true,
    capabilities: () => new CapabilitySet([
      Capability.Query,
      Capability.SchemaIntrospect,
      Capability.Browse,
    ]),
    execute: async () => {
      executed += 1;
      return { shape: 'tabular' as const, columns: [], rows: [], truncated: false };
    },
    introspect: async () => ({ objects: [account, user] }),
    describe: async (ref: typeof account | typeof user) => ({
      ref,
      detail: [{
        kind: 'columns' as const,
        columns: ref.name === 'user' ? userColumns : accountColumns,
      }],
    }),
    relations: async () => [relation],
    browse: async () => ({
      shape: 'tabular' as const,
      columns: [{ name: 'id' }, { name: 'name' }],
      rows: [['user-1', 'Ada'], ['user-2', 'Grace']],
      truncated: false,
    }),
    count: async () => 2,
  } as unknown as DataSource;
  const profile: ConnectionProfile = {
    id: 'clarify',
    name: 'Clarify',
    driver: 'postgres',
    options: {},
  };
  const seen: SqlDraftInput[] = [];
  const generator: SqlGenerator = {
    generate: async (input) => {
      seen.push(input);
      return seen.length === 1
        ? {
            needInput: [{
              table: 'public.account',
              columns: ['user_id'],
              question: 'Which user should own this account?',
            }],
          }
        : {
            sql: "INSERT INTO public.account (user_id) VALUES ('user-2')",
            explanation: 'Uses the selected user.',
          };
    },
  };
  const store = createAppStore({
    connectionService: {
      readPassword: async () => ok(null),
      list: async () => [profile],
      open: async () => ok(source),
      save: async () => {},
      remove: async () => {},
    },
    generator,
    initial: profile,
  });
  await store.getState().init();
  store.setState({ current: account });

  await store.getState().generateFromNl('create an account');
  expect(store.getState().referencePicker?.request.prompt).toBe(
    'Which user should own this account?',
  );
  expect(store.getState().queryText).toBe('');
  store.getState().selectReferencePicker(1);
  await store.getState().chooseReference();

  expect(seen).toHaveLength(2);
  expect(seen[0]?.canRequestInput).toBe(true);
  expect(seen[1]?.canRequestInput).toBe(false);
  expect(seen[1]?.task).toMatchObject({
    kind: 'generate',
    resolvedInputs: [{
      table: 'public.account',
      columns: ['user_id'],
      values: ['user-2'],
    }],
  });
  expect(store.getState().queryText).toContain('INSERT INTO public.account');
  expect(store.getState().assistantClarification).toBeNull();
  expect(store.getState().referencePicker).toBeNull();
  expect(executed).toBe(0);
});

test('the NL schema context carries column facts and sends a small database whole', async () => {
  // Two schemas, well under the column budget: everything is sent regardless of
  // how the schemas are arranged. Trimming is a response to size, not a guess
  // about which schema is "the business one" (docs/adr/0016 §2). Columns arrive
  // with the facts a model cannot infer: type, key role, nullability, enums.
  const columns = {
    'public.projects': [
      { name: 'id', dataType: 'uuid', nullable: false, isPrimaryKey: true, insertBehavior: { kind: 'default', expression: 'gen_random_uuid()' } },
      { name: 'status', dataType: 'project_status', nullable: false, isPrimaryKey: false, insertBehavior: { kind: 'required' }, enumValues: ['in_progress', 'completed'] },
    ],
    'mastra.threads': [
      { name: 'id', dataType: 'text', nullable: false, isPrimaryKey: true },
    ],
  } as const;
  const source = {
    id: 's',
    connect: async () => ok(undefined),
    disconnect: async () => {},
    ping: async () => true,
    capabilities: () => new CapabilitySet([Capability.Query, Capability.SchemaIntrospect]),
    execute: async () => ({ shape: 'tabular', columns: [], rows: [], truncated: false }),
    introspect: async () => ({
      objects: [
        { namespace: 'public', name: 'projects', kind: 'table' },
        { namespace: 'mastra', name: 'threads', kind: 'table' },
      ],
    }),
    describe: async (ref: { namespace?: string; name: string }) => ({
      ref,
      detail: [
        {
          kind: 'columns',
          columns: columns[`${ref.namespace}.${ref.name}` as keyof typeof columns] ?? [],
        },
      ],
    }),
  } as unknown as DataSource;

  let seen: SqlDraftInput | null = null;
  const generator: SqlGenerator = {
    generate: async (input) => {
      seen = input;
      return { sql: 'SELECT 1', explanation: 'x' };
    },
  };
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'postgres', options: {} };
  const store = createAppStore({
    connectionService: { readPassword: async () => ok(null), list: async () => [profile], open: async () => ok(source), save: async () => {}, remove: async () => {} },
    generator,
    initial: profile,
  });
  await store.getState().init();

  store.getState().focusPane('editor'); // lazily builds the catalog
  for (let i = 0; i < 50 && !store.getState().catalog; i++) await Promise.resolve();

  store.setState({ current: { namespace: 'public', name: 'projects', kind: 'table' } });
  await store.getState().generateFromNl('projects in progress');

  const input = seen as unknown as SqlDraftInput;
  expect(input.task).toEqual({
    kind: 'generate',
    prompt: 'projects in progress',
    focus: 'public.projects',
  });
  const names = input.schema.tables.map((t) => t.name);
  expect(names).toEqual(['public.projects', 'mastra.threads']); // focused table first
  expect(input.schema.omitted).toBeUndefined(); // nothing dropped — it all fits

  const projects = input.schema.tables.find((t) => t.name === 'public.projects');
  expect(projects?.columns).toEqual([
    {
      name: 'id',
      type: 'uuid',
      nullable: false,
      primaryKey: true,
      insertBehavior: { kind: 'default', expression: 'gen_random_uuid()' },
    },
    {
      name: 'status',
      type: 'project_status',
      nullable: false,
      primaryKey: false,
      insertBehavior: { kind: 'required' },
      enumValues: ['in_progress', 'completed'],
    },
  ]);
});

test('a focused table beyond the global describe cap keeps its columns and parent relation', async () => {
  const account = { namespace: 'public', name: 'account', kind: 'table' as const };
  const user = { namespace: 'public', name: 'user', kind: 'table' as const };
  const filler = Array.from({ length: 205 }, (_, index) => ({
    namespace: 'mastra',
    name: `table_${String(index).padStart(3, '0')}`,
    kind: 'table' as const,
  }));
  const columns = [{
    name: 'id',
    dataType: 'text',
    nullable: false,
    isPrimaryKey: true,
    insertBehavior: { kind: 'required' as const },
  }];
  const relation = {
    from: account,
    columns: ['user_id'],
    to: user,
    refColumns: ['id'],
  };
  let described: readonly string[] = [];
  const source = {
    id: 'large',
    connect: async () => ok(undefined),
    disconnect: async () => {},
    ping: async () => true,
    capabilities: () => new CapabilitySet([Capability.Query, Capability.SchemaIntrospect]),
    execute: async () => ({ shape: 'tabular' as const, columns: [], rows: [], truncated: false }),
    introspect: async () => ({ objects: [...filler, account, user] }),
    describe: async (ref: { namespace?: string; name: string; kind: 'table' }) => ({
      ref,
      detail: [{ kind: 'columns' as const, columns }],
    }),
    describeAll: async (refs: readonly { namespace?: string; name: string }[]) => {
      described = refs.map((ref) => `${ref.namespace}.${ref.name}`);
      return new Map(refs.map((ref) => [
        `${ref.namespace}.${ref.name}`,
        ref.name === 'account'
          ? [...columns, { ...columns[0]!, name: 'user_id', isPrimaryKey: false }]
          : columns,
      ]));
    },
    relations: async () => [relation],
  } as unknown as DataSource;
  let seen: SqlDraftInput | null = null;
  const profile: ConnectionProfile = { id: 'large', name: 'Large', driver: 'postgres', options: {} };
  const store = createAppStore({
    connectionService: {
      readPassword: async () => ok(null),
      list: async () => [profile],
      open: async () => ok(source),
      save: async () => {},
      remove: async () => {},
    },
    generator: {
      generate: async (input) => {
        seen = input;
        return { sql: 'SELECT 1', explanation: '' };
      },
    },
    initial: profile,
  });
  await store.getState().init();
  store.setState({ current: account });

  await store.getState().generateFromNl('create an account');

  expect(described.slice(0, 2).sort()).toEqual(['public.account', 'public.user']);
  const input = seen as unknown as SqlDraftInput;
  expect(input.schema.tables.map((table) => table.name).sort()).toEqual([
    'public.account',
    'public.user',
  ]);
  expect(input.schema.relations).toEqual([{
    from: 'public.account',
    columns: ['user_id'],
    to: 'public.user',
    refColumns: ['id'],
  }]);
});

test('cancelling while the catalog is still building spends no provider call', async () => {
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const source = {
    id: 's',
    connect: async () => ok(undefined),
    disconnect: async () => {},
    ping: async () => true,
    capabilities: () => new CapabilitySet([Capability.Query, Capability.SchemaIntrospect]),
    execute: async () => ({ shape: 'tabular', columns: [], rows: [], truncated: false }),
    introspect: async () => ({ objects: [{ namespace: 'public', name: 'projects', kind: 'table' }] }),
    describe: async (ref: { namespace?: string; name: string }) => {
      await gate;
      return { ref, detail: [{ kind: 'columns', columns: [] }] };
    },
  } as unknown as DataSource;

  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'postgres', options: {} };
  const store = createAppStore({
    connectionService: { readPassword: async () => ok(null), list: async () => [profile], open: async () => ok(source), save: async () => {}, remove: async () => {} },
    generator: { generate: async () => { calls += 1; return { sql: 'SELECT 1', explanation: '' }; } },
    initial: profile,
  });
  await store.getState().init();

  const asking = store.getState().generateFromNl('list the projects');
  store.getState().cancelAssistant(); // esc while the schema is still loading
  release();
  await asking;

  expect(calls).toBe(0); // the wait was abandoned before spending the request
  expect(store.getState().mode).toBe('normal');
});

test('an in-flight catalog build is awaited rather than generating with no schema', async () => {
  // The catalog builds lazily and is NOT awaited on focus, so a user who opens
  // the editor and immediately asks used to reach the model with `(no tables)` —
  // silently, since nothing reports it. On a real 168-table database that build
  // took ~10s, making the empty-schema path the common case, not the edge one.
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const source = {
    id: 's',
    connect: async () => ok(undefined),
    disconnect: async () => {},
    ping: async () => true,
    capabilities: () => new CapabilitySet([Capability.Query, Capability.SchemaIntrospect]),
    execute: async () => ({ shape: 'tabular', columns: [], rows: [], truncated: false }),
    introspect: async () => ({ objects: [{ namespace: 'public', name: 'projects', kind: 'table' }] }),
    describe: async (ref: { namespace?: string; name: string }) => {
      await gate; // hold the build open the way a slow catalog round-trip does
      return {
        ref,
        detail: [{ kind: 'columns', columns: [{ name: 'id', dataType: 'uuid', nullable: false, isPrimaryKey: true }] }],
      };
    },
  } as unknown as DataSource;

  let seen: SqlDraftInput | null = null;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'postgres', options: {} };
  const store = createAppStore({
    connectionService: { readPassword: async () => ok(null), list: async () => [profile], open: async () => ok(source), save: async () => {}, remove: async () => {} },
    generator: { generate: async (input) => { seen = input; return { sql: 'SELECT 1', explanation: '' }; } },
    initial: profile,
  });
  await store.getState().init();

  store.getState().focusPane('editor'); // starts the build; does not await it
  const asking = store.getState().generateFromNl('list the projects');
  release(); // the catalog finishes while the request is already in flight
  await asking;

  const input = seen as unknown as SqlDraftInput;
  expect(input.schema.tables.map((t) => t.name)).toEqual(['public.projects']);
});

test('with no focused table nothing is withheld — there is no relevance to infer', async () => {
  let seen: SqlDraftInput | null = null;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const store = createAppStore({
    connectionService: serviceFor(profile),
    generator: {
      generate: async (input) => {
        seen = input;
        return { sql: 'SELECT 1', explanation: '' };
      },
    },
    initial: profile,
  });
  await store.getState().init();
  store.setState({
    catalog: {
      schemas: ['public', 'mastra'],
      tables: ['projects', 'threads'],
      tablesBySchema: { public: ['projects'], mastra: ['threads'] },
      columnsByTable: {
        'public.projects': [{ name: 'id', dataType: 'uuid', nullable: false, isPrimaryKey: true }],
        'mastra.threads': [{ name: 'id', dataType: 'text', nullable: false, isPrimaryKey: true }],
      },
      relations: [],
    },
    current: null,
  });

  await store.getState().generateFromNl('anything');

  const input = seen as unknown as SqlDraftInput;
  expect(input.schema.tables.map((t) => t.name).sort()).toEqual([
    'mastra.threads',
    'public.projects',
  ]);
  expect(input.schema.omitted).toBeUndefined();
});

test('over the column budget, the focused table survives and the rest is reported', async () => {
  // A database too large to send whole. What matters is that the trim is driven
  // by size and relevance — the focused table and its schema first — rather than
  // by assuming one schema holds everything worth knowing.
  const wide = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      name: `c${i}`,
      dataType: 'text',
      nullable: true,
      isPrimaryKey: false,
    }));
  const tablesBySchema: Record<string, string[]> = { app: ['orders'], vendor: [] };
  const columnsByTable: Record<string, unknown> = { 'app.orders': wide(40) };
  for (let i = 0; i < 60; i++) {
    tablesBySchema.vendor!.push(`bulk_${i}`);
    columnsByTable[`vendor.bulk_${i}`] = wide(40); // 2400 columns total, budget is 1500
  }

  let seen: SqlDraftInput | null = null;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'postgres', options: {} };
  const store = createAppStore({
    connectionService: serviceFor(profile),
    generator: {
      generate: async (input) => {
        seen = input;
        return { sql: 'SELECT 1', explanation: '' };
      },
    },
    initial: profile,
  });
  await store.getState().init();
  store.setState({
    catalog: {
      schemas: ['app', 'vendor'],
      tables: ['orders', ...tablesBySchema.vendor!],
      tablesBySchema,
      columnsByTable: columnsByTable as never,
      relations: [],
    },
    current: { namespace: 'app', name: 'orders', kind: 'table' },
  });

  await store.getState().generateFromNl('recent orders');

  const input = seen as unknown as SqlDraftInput;
  expect(input.schema.tables[0]?.name).toBe('app.orders'); // focused table is never the one cut
  const sent = input.schema.tables.reduce((n, t) => n + t.columns.length, 0);
  expect(sent).toBeLessThanOrEqual(1500);
  expect(input.schema.omitted?.tableCount).toBe(61 - input.schema.tables.length);
  expect(input.schema.omitted?.schemas).toEqual(['vendor']); // the gap is locatable
});

test('declared foreign keys narrow the context to what the focused table reaches', async () => {
  // Two products sharing one server: the tables the user's table can actually
  // join to, plus the rest of its own schema, go; the other product's schema is
  // reported rather than sent. Without relations (the test above) nothing is cut
  // — the narrowing is only as good as the evidence for it.
  const col = { name: 'id', dataType: 'int', nullable: false, isPrimaryKey: true };
  let seen: SqlDraftInput | null = null;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'postgres', options: {} };
  const store = createAppStore({
    connectionService: serviceFor(profile),
    generator: {
      generate: async (input) => {
        seen = input;
        return { sql: 'SELECT 1', explanation: '' };
      },
    },
    initial: profile,
  });
  await store.getState().init();
  store.setState({
    catalog: {
      schemas: ['app', 'vendor'],
      tables: ['orders', 'order_items', 'products', 'notes', 'invoices', 'ledger'],
      tablesBySchema: {
        app: ['orders', 'order_items', 'products', 'notes'],
        vendor: ['invoices', 'ledger'],
      },
      columnsByTable: {
        'app.orders': [col],
        'app.order_items': [col],
        'app.products': [col],
        'app.notes': [col],
        'vendor.invoices': [col],
        'vendor.ledger': [col],
      },
      relations: [
        {
          from: { namespace: 'app', name: 'order_items', kind: 'table' },
          columns: ['order_id'],
          to: { namespace: 'app', name: 'orders', kind: 'table' },
          refColumns: ['id'],
        },
        {
          from: { namespace: 'app', name: 'order_items', kind: 'table' },
          columns: ['product_id'],
          to: { namespace: 'app', name: 'products', kind: 'table' },
          refColumns: ['id'],
        },
      ],
    },
    current: { namespace: 'app', name: 'orders', kind: 'table' },
  });

  await store.getState().generateFromNl('what sold most');

  const input = seen as unknown as SqlDraftInput;
  expect(input.schema.tables.map((t) => t.name).sort()).toEqual([
    'app.notes', // no foreign key of its own, but the user's schema is kept whole
    'app.order_items', // one hop
    'app.orders', // the table in view
    'app.products', // two hops, through the junction
  ]);
  expect(input.schema.omitted).toEqual({
    tableCount: 2,
    schemas: ['vendor'],
    // Names cost a fraction of columns and are what makes a follow-up answerable.
    names: ['vendor.invoices', 'vendor.ledger'],
  });
});

test('a table the question names is sent even when nothing relates it to the focus', async () => {
  // Relevance by relation is a guess about what the question needs; naming the
  // table is not. Whole-token matching keeps `order_items` from being pulled in
  // by the word "order", and makes CJK text a separator rather than a haystack.
  const col = { name: 'id', dataType: 'int', nullable: false, isPrimaryKey: true };
  let seen: SqlDraftInput | null = null;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'postgres', options: {} };
  const store = createAppStore({
    connectionService: serviceFor(profile),
    generator: {
      generate: async (input) => {
        seen = input;
        return { sql: 'SELECT 1', explanation: '' };
      },
    },
    initial: profile,
  });
  await store.getState().init();
  store.setState({
    catalog: {
      schemas: ['app', 'vendor'],
      tables: ['orders', 'order_items', 'invoices', 'ledger'],
      tablesBySchema: { app: ['orders', 'order_items'], vendor: ['invoices', 'ledger'] },
      columnsByTable: {
        'app.orders': [col],
        'app.order_items': [col],
        'vendor.invoices': [col],
        'vendor.ledger': [col],
      },
      relations: [
        {
          from: { namespace: 'app', name: 'order_items', kind: 'table' },
          columns: ['order_id'],
          to: { namespace: 'app', name: 'orders', kind: 'table' },
          refColumns: ['id'],
        },
      ],
    },
    current: { namespace: 'app', name: 'orders', kind: 'table' },
  });

  await store.getState().generateFromNl('把 invoices 里的金额汇总一下');

  const input = seen as unknown as SqlDraftInput;
  expect(input.schema.tables.map((t) => t.name).sort()).toEqual([
    'app.order_items',
    'app.orders',
    'vendor.invoices', // named outright, so it survives the relevance cut
  ]);
  expect(input.schema.omitted).toEqual({
    tableCount: 1,
    schemas: ['vendor'],
    names: ['vendor.ledger'],
  });
});

test('declared keys are sent with the schema, but only where both ends were sent', async () => {
  // The edges do double duty: they pick the tables AND tell the model how those
  // tables join. An edge whose other end was cut would name a join the model
  // cannot write, so it is dropped with the table it points at.
  const col = { name: 'id', dataType: 'int', nullable: false, isPrimaryKey: true };
  let seen: SqlDraftInput | null = null;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'postgres', options: {} };
  const store = createAppStore({
    connectionService: serviceFor(profile),
    generator: {
      generate: async (input) => {
        seen = input;
        return { sql: 'SELECT 1', explanation: '' };
      },
    },
    initial: profile,
  });
  await store.getState().init();
  store.setState({
    catalog: {
      schemas: ['app', 'vendor'],
      tables: ['orders', 'shipments', 'ledger', 'invoices'],
      tablesBySchema: { app: ['orders', 'shipments'], vendor: ['ledger', 'invoices'] },
      columnsByTable: {
        'app.orders': [col],
        'app.shipments': [col],
        'vendor.ledger': [col],
        'vendor.invoices': [col],
      },
      relations: [
        {
          from: { namespace: 'app', name: 'shipments', kind: 'table' },
          columns: ['parcel_of'],
          to: { namespace: 'app', name: 'orders', kind: 'table' },
          refColumns: ['id'],
        },
        // Another product's schema: joined to each other, reachable from
        // nothing the user is looking at, so both ends fall to the relevance
        // cut — and the edge between them must go with them.
        {
          from: { namespace: 'vendor', name: 'ledger', kind: 'table' },
          columns: ['invoice_ref'],
          to: { namespace: 'vendor', name: 'invoices', kind: 'table' },
          refColumns: ['id'],
        },
      ],
    },
    current: { namespace: 'app', name: 'orders', kind: 'table' },
  });

  await store.getState().generateFromNl('包裹情况');

  const input = seen as unknown as SqlDraftInput;
  expect(input.schema.relations).toEqual([
    { from: 'app.shipments', columns: ['parcel_of'], to: 'app.orders', refColumns: ['id'] },
  ]);
  expect(input.schema.tables.map((t) => t.name).sort()).toEqual([
    'app.orders',
    'app.shipments',
  ]);
});

test('a table the catalog never described is reported, not sent as an empty shell', async () => {
  // Past CATALOG_DESCRIBE_LIMIT a table is in the catalog by name only. Sent, it
  // renders as `app.archived()` — indistinguishable from a table that HAS no
  // columns, so the model neither distrusts it nor asks for it (the prompt only
  // sanctions asking for tables that are not listed), and invents its columns
  // instead. It also costs no budget, so it would always fit. Reporting it keeps
  // the follow-up path open, which is the whole point of naming the gap.
  const col = { name: 'id', dataType: 'int', nullable: false, isPrimaryKey: true };
  let seen: SqlDraftInput | null = null;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'postgres', options: {} };
  const store = createAppStore({
    connectionService: serviceFor(profile),
    generator: {
      generate: async (input) => {
        seen = input;
        return { sql: 'SELECT 1', explanation: '' };
      },
    },
    initial: profile,
  });
  await store.getState().init();
  store.setState({
    catalog: {
      schemas: ['app'],
      tables: ['orders', 'archived'],
      tablesBySchema: { app: ['orders', 'archived'] },
      columnsByTable: { 'app.orders': [col] }, // 'app.archived' was never described
      relations: [],
    },
    current: { namespace: 'app', name: 'orders', kind: 'table' },
  });

  await store.getState().generateFromNl('recent orders');

  const input = seen as unknown as SqlDraftInput;
  expect(input.schema.tables.map((t) => t.name)).toEqual(['app.orders']);
  expect(input.schema.omitted).toEqual({
    tableCount: 1,
    schemas: ['app'],
    names: ['app.archived'],
  });
  // Reporting it is what re-opens the follow-up: with nothing withheld the
  // generator is offered no way to ask, and a bare name it cannot resolve is
  // worse than no name at all.
  expect(input.canRequestTables).toBe(true);
});

test('the assistant session is bounded, memory-only, and scoped to one connection', async () => {
  const generator: SqlGenerator = {
    generate: async () => ({ sql: 'SELECT 1', explanation: 'one' }),
  };
  const profile: ConnectionProfile = {
    id: 'x',
    name: 'X',
    driver: 'sqlite',
    options: {},
  };
  let persisted = 0;
  const store = createAppStore({
    connectionService: serviceFor(profile),
    generator,
    initial: profile,
    historyStore: {
      load: async () => [],
      save: async () => { persisted += 1; },
    },
  });
  await store.getState().init();
  store.setState({
    nlHistory: Array.from({ length: 50 }, (_, i) => `prompt ${i}`),
  });

  await store.getState().generateFromNl('  prompt 50  ');
  await store.getState().generateFromNl('prompt 50');

  expect(store.getState().nlHistory).toHaveLength(50);
  expect(store.getState().nlHistory[0]).toBe('prompt 1');
  expect(store.getState().nlHistory.at(-1)).toBe('prompt 50');
  expect(persisted).toBe(0);

  await store.getState().connectProfile({
    id: 'y',
    name: 'Y',
    driver: 'sqlite',
    options: {},
  });
  expect(store.getState().nlHistory).toEqual([]);
  expect(store.getState().queryText).toBe('');
  expect(store.getState().assistantExplanation).toBeNull();
  expect(store.getState().assistantKind).toBeNull();

  await store.getState().generateFromNl('new connection prompt');
  expect(store.getState().nlHistory).toEqual(['new connection prompt']);
  store.getState().disconnect();
  expect(store.getState().nlHistory).toEqual([]);
  expect(store.getState().queryText).toBe('');
  expect(store.getState().assistantExplanation).toBeNull();
  expect(store.getState().assistantKind).toBeNull();
});

test('NL is unavailable (and beginNl is a no-op) without a generator', () => {
  const profile: ConnectionProfile = {
    id: 'x',
    name: 'X',
    driver: 'sqlite',
    options: {},
  };
  const store = createAppStore({ connectionService: serviceFor(profile) });
  expect(store.getState().nlAvailable).toBe(false);

  store.getState().beginNl();
  expect(store.getState().mode).toBe('normal');
  expect(store.getState().assistantError).toBe(
    'configure an LLM provider to enable AI (NL→SQL)',
  );
});

test('Ask AI owns editor focus, and focusing another pane exits its prompt', () => {
  const profile: ConnectionProfile = {
    id: 'x',
    name: 'X',
    driver: 'sqlite',
    options: {},
  };
  const generator: SqlGenerator = {
    generate: async () => ({ sql: 'SELECT 1', explanation: 'one' }),
  };
  const store = createAppStore({ connectionService: serviceFor(profile), generator });
  store.setState({ queryable: true, focus: 'grid', editorExpanded: false });

  store.getState().beginNl();
  expect(store.getState().mode).toBe('nl');
  expect(store.getState().focus).toBe('editor');
  expect(store.getState().editorExpanded).toBe(true);

  store.getState().focusPane('sidebar');
  expect(store.getState().mode).toBe('normal');
  expect(store.getState().focus).toBe('sidebar');
});

test('focusing the SQL editor exits the Ask AI prompt', () => {
  const profile: ConnectionProfile = {
    id: 'x',
    name: 'X',
    driver: 'sqlite',
    options: {},
  };
  const generator: SqlGenerator = {
    generate: async () => ({ sql: 'SELECT 1', explanation: 'one' }),
  };
  const store = createAppStore({ connectionService: serviceFor(profile), generator });
  store.setState({ queryable: true });

  store.getState().beginNl();
  store.getState().focusPane('editor');

  expect(store.getState().mode).toBe('normal');
  expect(store.getState().focus).toBe('editor');
});

test('cancelling NL generation aborts the request and ignores a late result', async () => {
  let requestSignal: AbortSignal | undefined;
  let resolveGeneration: (value: { sql: string; explanation: string }) => void = () => {};
  const response = new Promise<{ sql: string; explanation: string }>((resolve) => {
    resolveGeneration = resolve;
  });
  const generator: SqlGenerator = {
    generate: async (_input, signal?: AbortSignal) => {
      requestSignal = signal;
      return response;
    },
  };
  const profile: ConnectionProfile = {
    id: 'x',
    name: 'X',
    driver: 'sqlite',
    options: {},
  };
  const store = createAppStore({ connectionService: serviceFor(profile), generator });
  store.getState().setQuery('SELECT keep_this_draft');
  // Catalog already built, so this case is about the in-flight provider request
  // rather than the wait that precedes it (covered by the next test).
  store.setState({
    catalog: { schemas: [], tables: [], tablesBySchema: {}, columnsByTable: {}, relations: [] },
  });

  const pending = store.getState().generateFromNl('replace the draft');
  expect(store.getState().mode).toBe('generating');
  expect(store.getState().nlHistory).toEqual(['replace the draft']);

  store.getState().cancelAssistant();
  expect(requestSignal?.aborted).toBe(true);
  expect(store.getState().mode).toBe('normal');
  expect(store.getState().notice).toBe('AI generation cancelled');

  resolveGeneration({ sql: 'SELECT stale_result', explanation: 'too late' });
  await pending;

  expect(store.getState().queryText).toBe('SELECT keep_this_draft');
  expect(store.getState().assistantExplanation).toBeNull();
  expect(store.getState().assistantError).toBeNull();
});

test('a genuine edit invalidates assistant feedback tied to the previous draft', () => {
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const store = createAppStore({ connectionService: serviceFor(profile) });

  // Seed provider feedback without a DB: asking for AI with no provider sets it.
  store.getState().beginNl();
  expect(store.getState().assistantError).not.toBeNull();

  // Both the error and explanation belong to the prior draft.
  store.setState({ assistantExplanation: 'stale explanation', assistantKind: 'read' });
  store.getState().setQuery('select 1');
  expect(store.getState().assistantError).toBeNull();
  expect(store.getState().assistantExplanation).toBeNull();
  expect(store.getState().assistantKind).toBeNull();

  // A same-text echo is the native widget acknowledging a programmatic write,
  // not a new draft, so it must not invalidate feedback.
  store.getState().beginNl();
  store.getState().setQuery('select 1');
  expect(store.getState().assistantError).not.toBeNull();
});

test('exportGrid stages a y/n confirm; confirming writes and reports a notice', async () => {
  const state = { buf: '', closed: false };
  const exporter: Exporter = {
    open: async (target) => {
      const sink = {
        path: target.path,
        write: async (c: string) => ((state.buf += c), ok(undefined)),
        close: async () => ((state.closed = true), ok(undefined)),
        abort: async () => {},
      };
      return ok(sink);
    },
  };
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const store = createAppStore({ connectionService: serviceFor(profile), exporter });
  store.setState({
    surface: 'query',
    result: { shape: 'tabular', columns: [{ name: 'id' }, { name: 'label' }], rows: [[1, 'a'], [2, 'b']], truncated: false },
  });

  // X stages the confirm — nothing is written yet (the dialog owns the screen).
  store.getState().exportGrid();
  expect(store.getState().mode).toBe('confirm');
  expect(store.getState().pending?.statement).toContain('query-result.csv');
  expect(state.buf).toBe('');

  // y runs it: the file is written and the result surfaces as a notice.
  await store.getState().confirmPending();
  expect(state.buf).toBe('id,label\n1,a\n2,b\n');
  expect(state.closed).toBe(true);
  expect(store.getState().mode).toBe('normal');
  expect(store.getState().notice).toContain('exported 2 rows');
});

test('esc cancels an in-flight export: sink aborted, not finalized, cancelled notice', async () => {
  let aborted = false;
  let closed = false;
  const exporter: Exporter = {
    open: async (t) =>
      ok({
        path: t.path,
        write: async () => ok(undefined),
        close: async () => ((closed = true), ok(undefined)),
        abort: async () => void (aborted = true),
      }),
  };
  // A Browsable source whose first page stays pending until we release the gate,
  // so the export is deterministically "in flight" when we cancel it.
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const source = {
    id: 'g',
    connect: async () => ok(undefined),
    disconnect: async () => {},
    ping: async () => true,
    capabilities: () => new CapabilitySet([]),
    browse: async () => {
      await gate;
      return { shape: 'tabular', columns: [{ name: 'id' }], rows: [[1]], truncated: false };
    },
    count: async () => 1,
  } as unknown as DataSource;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const service: ConnectionService = {
    readPassword: async () => ok(null),
    list: async () => [profile],
    open: async () => ok(source),
    save: async () => {},
    remove: async () => {},
  };
  const store = createAppStore({ connectionService: service, initial: profile, exporter });
  await store.getState().init();
  store.setState({ surface: 'browse', current: { name: 't', kind: 'table' } });

  store.getState().exportGrid();
  expect(store.getState().mode).toBe('confirm');
  const done = store.getState().confirmPending(); // starts the export; browse is gated
  await Promise.resolve();
  expect(store.getState().mode).toBe('exporting');

  store.getState().cancelExport();
  release(); // let the in-flight page resolve so the loop notices the abort
  await done;

  expect(aborted).toBe(true);
  expect(closed).toBe(false); // never finalized
  expect(store.getState().mode).toBe('normal');
  expect(store.getState().notice).toContain('cancelled');
});

test('the export confirm cycles CSV → JSON → SQL for a dialect-backed table', async () => {
  const noop: Exporter = {
    open: async (t) => ok({ path: t.path, write: async () => ok(undefined), close: async () => ok(undefined), abort: async () => {} }),
  };
  const source = {
    id: 's',
    connect: async () => ok(undefined),
    disconnect: async () => {},
    ping: async () => true,
    capabilities: () => new CapabilitySet([]),
    browse: async () => ({ shape: 'tabular', columns: [{ name: 'id' }], rows: [], truncated: false }),
    count: async () => 0,
    insertDump: () => 'INSERT INTO "widget" ...;', // makes it SqlDumpable
  } as unknown as DataSource;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const service: ConnectionService = { readPassword: async () => ok(null), list: async () => [profile], open: async () => ok(source), save: async () => {}, remove: async () => {} };
  const store = createAppStore({ connectionService: service, initial: profile, exporter: noop });
  await store.getState().init();
  store.setState({ surface: 'browse', current: { name: 'widget', kind: 'table' } });

  store.getState().exportGrid();
  expect(store.getState().exportFormat).toBe('csv');
  expect(store.getState().pending?.statement).toContain('widget.csv');
  // The dialog gets the whole option set + current selection (segmented radio).
  expect(store.getState().pending?.choice).toEqual({
    label: 'format',
    options: ['CSV', 'JSON', 'SQL'],
    selected: 'CSV',
  });

  store.getState().cycleExportFormat();
  expect(store.getState().exportFormat).toBe('json');
  expect(store.getState().pending?.statement).toContain('widget.json');
  expect(store.getState().pending?.choice?.selected).toBe('JSON');

  store.getState().cycleExportFormat();
  expect(store.getState().exportFormat).toBe('sql');
  expect(store.getState().pending?.statement).toContain('widget.sql');

  store.getState().cycleExportFormat(); // wraps back
  expect(store.getState().exportFormat).toBe('csv');
});

test('cancelling the export confirm writes nothing', () => {
  let opened = false;
  const exporter: Exporter = { open: async (t) => ((opened = true), ok({ path: t.path, write: async () => ok(undefined), close: async () => ok(undefined), abort: async () => {} })) };
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const store = createAppStore({ connectionService: serviceFor(profile), exporter });
  store.setState({ surface: 'query', result: { shape: 'tabular', columns: [{ name: 'id' }], rows: [[1]], truncated: false } });

  store.getState().exportGrid();
  store.getState().cancelPending();

  expect(store.getState().mode).toBe('normal');
  expect(store.getState().pending).toBeNull();
  expect(opened).toBe(false); // never touched the sink
});

const noopExporter: Exporter = {
  open: async (t) =>
    ok({ path: t.path, write: async () => ok(undefined), close: async () => ok(undefined), abort: async () => {} }),
};

/** A Browsable source; `sqlDump` adds the SqlDumpable capability (SQL format). */
const browsableSource = (opts?: { sqlDump?: boolean }): DataSource =>
  ({
    id: 's',
    connect: async () => ok(undefined),
    disconnect: async () => {},
    ping: async () => true,
    capabilities: () => new CapabilitySet([]),
    browse: async () => ({ shape: 'tabular', columns: [{ name: 'id' }], rows: [], truncated: false }),
    count: async () => 0,
    ...(opts?.sqlDump ? { insertDump: () => 'INSERT INTO "t" (...) VALUES (...);' } : {}),
  }) as unknown as DataSource;

/** Connect the store to `source` (so `active` is set) and seat two tables `a`,`b`
 *  under an expanded Tables category. Returns the connected store. */
const storeWithTables = async (source: DataSource, exporter: Exporter) => {
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const service: ConnectionService = { readPassword: async () => ok(null), list: async () => [profile], open: async () => ok(source), save: async () => {}, remove: async () => {} };
  const store = createAppStore({ connectionService: service, initial: profile, exporter });
  await store.getState().init();
  store.setState({
    objects: [{ name: 'a', kind: 'table' }, { name: 'b', kind: 'table' }],
    rootExpanded: true,
    expandedCats: new Set<ObjectKind>(['table']),
  });
  return store;
};

test('v marks tables (toggle) and X stages a batch export of the marked set', async () => {
  const store = await storeWithTables(browsableSource({ sqlDump: true }), noopExporter);
  const rows = store.getState().treeRows();
  const iA = rows.findIndex((r) => r.type === 'object' && r.ref.name === 'a');
  const iB = rows.findIndex((r) => r.type === 'object' && r.ref.name === 'b');

  store.setState({ treeIndex: iA });
  store.getState().toggleMark();
  store.setState({ treeIndex: iB });
  store.getState().toggleMark();
  expect(store.getState().marks.size).toBe(2);

  // Toggling a marked row clears just that one (re-mark restores it).
  store.getState().toggleMark();
  expect(store.getState().marks.size).toBe(1);
  store.getState().toggleMark();
  expect(store.getState().marks.size).toBe(2);

  store.getState().exportSelectedTable();
  const p = store.getState().pending;
  expect(store.getState().mode).toBe('confirm');
  expect(p?.title).toContain('2 tables');
  expect(p?.statement).toContain('2 files'); // one file per table
  expect(p?.choice?.options).toEqual(['CSV', 'JSON', 'SQL']); // SqlDumpable → SQL offered
});

test('X on a schema/category node exports all its tables; on one table, a single file', async () => {
  const store = await storeWithTables(browsableSource(), noopExporter); // not SqlDumpable
  const rows = store.getState().treeRows();
  const iCat = rows.findIndex((r) => r.type === 'category');
  const iA = rows.findIndex((r) => r.type === 'object' && r.ref.name === 'a');

  // The "Tables" category → every table under it (batch, no marks).
  store.setState({ treeIndex: iCat, marks: new Set() });
  store.getState().exportSelectedTable();
  expect(store.getState().pending?.title).toContain('2 tables');

  // A single table row → a single-file confirm; SQL absent (source can't dump it).
  store.getState().cancelPending();
  store.setState({ treeIndex: iA, marks: new Set() });
  store.getState().exportSelectedTable();
  expect(store.getState().pending?.title).toContain('a (whole table)');
  expect(store.getState().pending?.statement).toContain('a.csv');
  expect(store.getState().pending?.choice?.options).toEqual(['CSV', 'JSON']);
});

test('batch export: CSV stays multi-file; JSON and SQL each combine into one file', async () => {
  const store = await storeWithTables(browsableSource({ sqlDump: true }), noopExporter);
  const iCat = store.getState().treeRows().findIndex((r) => r.type === 'category');
  store.setState({ treeIndex: iCat, marks: new Set(), exportFormat: 'csv' });

  store.getState().exportSelectedTable();
  expect(store.getState().pending?.title).toContain('CSV, one file each');
  expect(store.getState().pending?.statement).toContain('2 files');

  store.getState().cycleExportFormat(); // → JSON: one combined file
  expect(store.getState().exportFormat).toBe('json');
  expect(store.getState().pending?.title).toContain('one JSON file');
  expect(store.getState().pending?.statement).not.toContain('files');
  expect(store.getState().pending?.statement).toContain('export.json'); // sqlite ⇒ neutral base name

  store.getState().cycleExportFormat(); // → SQL: one combined file
  expect(store.getState().exportFormat).toBe('sql');
  expect(store.getState().pending?.title).toContain('one SQL file');
  expect(store.getState().pending?.statement).toContain('export.sql');
});

test('toggleMark is a no-op off a table/view row (e.g. the category header)', async () => {
  const store = await storeWithTables(browsableSource(), noopExporter);
  const iCat = store.getState().treeRows().findIndex((r) => r.type === 'category');
  store.setState({ treeIndex: iCat });
  store.getState().toggleMark();
  expect(store.getState().marks.size).toBe(0);
});

test('clearMarks drops every mark at once', async () => {
  const store = await storeWithTables(browsableSource(), noopExporter);
  store.setState({ marks: new Set(['table  a', 'table  b']) });
  store.getState().clearMarks();
  expect(store.getState().marks.size).toBe(0);
});

test('widen/narrow adjust the sidebar width by a step, clamped to bounds', () => {
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const store = createAppStore({ connectionService: serviceFor(profile) });
  const w0 = store.getState().sidebarWidth;

  store.getState().widenSidebar();
  expect(store.getState().sidebarWidth).toBe(w0 + SIDEBAR_STEP);
  store.getState().narrowSidebar();
  expect(store.getState().sidebarWidth).toBe(w0);

  for (let i = 0; i < 30; i++) store.getState().narrowSidebar();
  expect(store.getState().sidebarWidth).toBe(SIDEBAR_MIN); // floored, never below
  for (let i = 0; i < 60; i++) store.getState().widenSidebar();
  expect(store.getState().sidebarWidth).toBe(SIDEBAR_MAX); // capped, never above
});

test('0/$ move the column cursor to the ends, clamped when there are no columns', () => {
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const store = createAppStore({ connectionService: serviceFor(profile) });
  store.setState({
    result: {
      shape: 'tabular',
      columns: [{ name: 'id' }, { name: 'label' }, { name: 'note' }],
      rows: [[1, 'a', 'n']],
      truncated: false,
    },
    gridCol: 1,
  });

  store.getState().gridLastCol();
  expect(store.getState().gridCol).toBe(2);
  store.getState().gridFirstCol();
  expect(store.getState().gridCol).toBe(0);

  store.setState({ result: null, gridCol: 2 });
  store.getState().gridLastCol();
  expect(store.getState().gridCol).toBe(0); // never parks the cursor at -1
});

test('esc in a cell edit discards the draft and falls back to the value view', () => {
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const store = createAppStore({ connectionService: serviceFor(profile) });
  // Editing is a sub-state of inspecting a cell (single entry: view → `e`), so
  // cancel returns to view — the inspector stays open, it doesn't close to null.
  store.setState({
    inspector: {
      kind: 'cell',
      column: 'label',
      value: 'w1',
      offset: 0,
      mode: 'edit',
      ref: { name: 'widgets', kind: 'table' },
      editor: {
        kind: 'text',
        seed: { kind: 'value', text: 'w1' },
        jsonCanonical: false,
        allowNull: true,
        allowEmpty: true,
      },
      rowKey: [{ column: 'id', value: 1 }],
    },
  });
  store.getState().cancelEdit();
  expect(store.getState().inspector).toMatchObject({ kind: 'cell', mode: 'view' });
});

// ── cell edit + JSON: jsonCanonical seeding, no-op saves, draft validation ──

/** A browse of `docs(id pk, payload jsonb)` with the cursor on the payload cell.
 *  `jsonCanonical` comes from the cached describe (`structure`), as in the app. */
const editFixture = (payloadCanonical: boolean) => {
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const store = createAppStore({ connectionService: serviceFor(profile) });
  store.setState({
    current: { name: 'docs', kind: 'table' },
    result: {
      shape: 'tabular',
      columns: [{ name: 'id' }, { name: 'payload' }],
      rows: [[1, '{"n":12345678901234567890,"a":[1,2]}']],
      truncated: false,
    },
    pkColumns: ['id'],
    gridRow: 0,
    gridCol: 1,
    structure: {
      ref: { name: 'docs', kind: 'table' },
      detail: [
        {
          kind: 'columns',
          columns: [
            { name: 'id', dataType: 'integer', nullable: false, isPrimaryKey: true },
            {
              name: 'payload',
              dataType: payloadCanonical ? 'jsonb' : 'text',
              nullable: true,
              isPrimaryKey: false,
              ...(payloadCanonical ? { jsonKind: 'canonical' as const } : {}),
            },
          ],
        },
      ],
    },
  });
  return store;
};

const capturedEditFixture = async () => {
  const previews: RowPatch[] = [];
  const source: DataSource & RowEditable & EditPreviewable = {
    id: 'captured-edit',
    connect: async () => ok(undefined),
    disconnect: async () => {},
    ping: async () => true,
    capabilities: () => new CapabilitySet([Capability.RowEdit]),
    insert: async () => ({ affected: 1 }),
    update: async () => ({ affected: 1 }),
    delete: async () => ({ affected: 1 }),
    previewInsert: () => 'insert preview',
    previewUpdate: (_ref: ObjectRef, _key: RowKey, patch: RowPatch) => {
      previews.push(patch);
      return 'update preview';
    },
    previewDelete: () => 'delete preview',
  };
  const profile: ConnectionProfile = {
    id: 'captured-edit',
    name: 'Captured edit',
    driver: 'postgres',
    options: {},
  };
  const store = createAppStore({
    connectionService: {
      readPassword: async () => ok(null),
      list: async () => [profile],
      open: async () => ok(source),
      save: async () => {},
      remove: async () => {},
    },
    initial: profile,
  });
  await store.getState().init();
  return { store, previews };
};

test('nullable text keeps database NULL distinct from an empty string', async () => {
  const { store, previews } = await capturedEditFixture();
  const ref = { name: 'notes', kind: 'table' as const };
  const structure = {
    ref,
    detail: [{
      kind: 'columns' as const,
      columns: [
        { name: 'id', dataType: 'integer', nullable: false, isPrimaryKey: true },
        { name: 'body', dataType: 'text', nullable: true, isPrimaryKey: false },
      ],
    }],
  };
  const focusBody = (value: string | null): void => store.setState({
    current: ref,
    result: {
      shape: 'tabular',
      columns: [{ name: 'id' }, { name: 'body' }],
      rows: [[1, value]],
      truncated: false,
    },
    structure,
    structureRelations: [],
    pkColumns: ['id'],
    gridRow: 0,
    gridCol: 1,
    inspector: null,
    mode: 'normal',
    pending: null,
    notice: null,
    error: null,
  });

  focusBody(null);
  store.getState().beginEdit();
  const nullEdit = store.getState().inspector;
  if (
    nullEdit?.kind !== 'cell' ||
    nullEdit.mode !== 'edit' ||
    nullEdit.editor.kind !== 'text'
  ) {
    throw new Error('expected text edit');
  }
  expect(nullEdit.editor.seed).toEqual({ kind: 'null' });
  store.getState().submitEdit({ kind: 'null' });
  expect(previews).toEqual([]);
  expect(store.getState().notice).toBe('no change');

  store.getState().beginEdit();
  store.getState().submitEdit({ kind: 'value', text: '' });
  expect(previews[0]).toEqual([{ column: 'body', value: '' }]);

  focusBody('memo');
  store.getState().beginEdit();
  store.getState().submitEdit({ kind: 'null' });
  expect(previews[1]).toEqual([{ column: 'body', value: null }]);
});

test('a database-generated column stays read-only without update semantics', async () => {
  const { store, previews } = await capturedEditFixture();
  const ref = { name: 'reports', kind: 'table' as const };
  store.setState({
    current: ref,
    result: {
      shape: 'tabular',
      columns: [{ name: 'id' }, { name: 'total' }],
      rows: [[1, 42]],
      truncated: false,
    },
    structure: {
      ref,
      detail: [{
        kind: 'columns',
        columns: [
          { name: 'id', dataType: 'integer', nullable: false, isPrimaryKey: true },
          {
            name: 'total',
            dataType: 'integer',
            nullable: false,
            isPrimaryKey: false,
            insertBehavior: { kind: 'generated', expression: 'price * quantity' },
          },
        ],
      }],
    },
    structureRelations: [],
    pkColumns: ['id'],
    gridRow: 0,
    gridCol: 1,
  });

  store.getState().beginEdit();

  expect(store.getState().inspector).toBeNull();
  expect(store.getState().error?.message).toContain('generated by the database');
  expect(previews).toEqual([]);
});

test('declared enums edit through a searchable closed set', async () => {
  const { store, previews } = await capturedEditFixture();
  const ref = { name: 'tasks', kind: 'table' as const };
  store.setState({
    current: ref,
    result: {
      shape: 'tabular',
      columns: [{ name: 'id' }, { name: 'status' }],
      rows: [[1, 'live']],
      truncated: false,
    },
    structure: {
      ref,
      detail: [{
        kind: 'columns',
        columns: [
          { name: 'id', dataType: 'integer', nullable: false, isPrimaryKey: true },
          {
            name: 'status',
            dataType: 'task_status',
            nullable: true,
            isPrimaryKey: false,
            enumValues: ['draft', 'live', ''],
          },
        ],
      }],
    },
    structureRelations: [],
    pkColumns: ['id'],
    gridRow: 0,
    gridCol: 1,
  });

  store.getState().beginEdit();
  const edit = store.getState().inspector;
  if (edit?.kind !== 'cell' || edit.mode !== 'edit' || edit.editor.kind !== 'choice') {
    throw new Error('expected enum choices');
  }
  expect(edit.editor.choices).toEqual([
    { label: 'NULL', value: null },
    { label: 'draft', value: 'draft' },
    { label: 'live', value: 'live' },
    { label: "''", value: '' },
  ]);
  expect(edit.editor.index).toBe(2);
  store.getState().setCellChoiceQuery('dra');
  store.getState().applyCellChoice();
  expect(previews[0]).toEqual([{ column: 'status', value: 'draft' }]);
});

test('a composite foreign key picker stages every child column atomically', async () => {
  const task = { namespace: 'public', name: 'tasks', kind: 'table' as const };
  const user = { namespace: 'public', name: 'users', kind: 'table' as const };
  const relation = {
    from: task,
    columns: ['tenant_id', 'user_id'],
    to: user,
    refColumns: ['tenant_id', 'id'],
  };
  const previews: RowPatch[] = [];
  const parentRows: ResultSet = {
    shape: 'tabular',
    columns: [{ name: 'tenant_id' }, { name: 'id' }, { name: 'name' }],
    rows: [['acme', 1, 'Ada'], ['beta', 9, 'Grace']],
    truncated: false,
  };
  const source: DataSource & RowEditable & EditPreviewable & Browsable &
    SchemaIntrospectable & RelationIntrospectable = {
      id: 'composite-reference',
      connect: async () => ok(undefined),
      disconnect: async () => {},
      ping: async () => true,
      capabilities: () => new CapabilitySet([
        Capability.SchemaIntrospect,
        Capability.Browse,
        Capability.RowEdit,
      ]),
      introspect: async () => ({ objects: [task, user] }),
      describe: async (ref) => ({
        ref,
        detail: [{
          kind: 'columns',
          columns: ref.name === 'users'
            ? [
                { name: 'tenant_id', dataType: 'text', nullable: false, isPrimaryKey: true },
                { name: 'id', dataType: 'integer', nullable: false, isPrimaryKey: true },
                { name: 'name', dataType: 'text', nullable: false, isPrimaryKey: false },
              ]
            : [
                { name: 'id', dataType: 'integer', nullable: false, isPrimaryKey: true },
                { name: 'tenant_id', dataType: 'text', nullable: true, isPrimaryKey: false },
                { name: 'user_id', dataType: 'integer', nullable: true, isPrimaryKey: false },
              ],
        }],
      }),
      relations: async () => [relation],
      browse: async (ref) => ref.name === 'users'
        ? parentRows
        : {
            shape: 'tabular',
            columns: [{ name: 'id' }, { name: 'tenant_id' }, { name: 'user_id' }],
            rows: [[7, 'acme', 1]],
            truncated: false,
          },
      count: async (ref) => ref.name === 'users' ? 2 : 1,
      insert: async () => ({ affected: 1 }),
      update: async () => ({ affected: 1 }),
      delete: async () => ({ affected: 1 }),
      previewInsert: () => 'insert preview',
      previewUpdate: (_ref, _key, patch) => {
        previews.push(patch);
        return 'update preview';
      },
      previewDelete: () => 'delete preview',
    };
  const profile: ConnectionProfile = {
    id: source.id,
    name: 'Composite reference',
    driver: 'postgres',
    options: {},
  };
  const store = createAppStore({
    connectionService: {
      readPassword: async () => ok(null),
      list: async () => [profile],
      open: async () => ok(source),
      save: async () => {},
      remove: async () => {},
    },
    initial: profile,
  });
  await store.getState().init();
  store.setState({
    current: task,
    result: {
      shape: 'tabular',
      columns: [{ name: 'id' }, { name: 'tenant_id' }, { name: 'user_id' }],
      rows: [[7, 'acme', 1]],
      truncated: false,
    },
    structure: await source.describe(task),
    structureRelations: [relation],
    pkColumns: ['id'],
    gridRow: 0,
    gridCol: 2,
  });

  store.getState().beginEdit();
  for (let tick = 0; tick < 10 && store.getState().referencePicker?.loading; tick += 1) {
    await Promise.resolve();
  }
  expect(store.getState().referencePicker?.index).toBe(0);
  store.getState().selectReferencePicker(1);
  await store.getState().chooseReference();
  expect(previews[0]).toEqual([
    { column: 'tenant_id', value: 'beta' },
    { column: 'user_id', value: 9 },
  ]);

  store.getState().cancelPending();
  store.setState({ inspector: null });
  store.getState().beginEdit();
  await store.getState().clearReferencePicker();
  expect(previews[1]).toEqual([
    { column: 'tenant_id', value: null },
    { column: 'user_id', value: null },
  ]);
});

test('beginEdit pretty-seeds a jsonCanonical column with its tokens verbatim', () => {
  const store = editFixture(true);
  store.getState().beginEdit();
  const cv = store.getState().inspector;
  if (cv?.kind !== 'cell' || cv.mode !== 'edit') throw new Error('expected edit mode');
  if (cv.editor.kind !== 'text' || cv.editor.seed.kind !== 'value') {
    throw new Error('expected text edit');
  }
  expect(cv.editor.jsonCanonical).toBe(true);
  expect(cv.editor.seed.text.split('\n').length).toBeGreaterThan(1); // pretty, not raw
  expect(cv.editor.seed.text).toContain('12345678901234567890'); // no parse→stringify
});

test('beginEdit seeds a plain column with the raw value untouched', () => {
  const store = editFixture(false);
  store.getState().beginEdit();
  const cv = store.getState().inspector;
  if (cv?.kind !== 'cell' || cv.mode !== 'edit') throw new Error('expected edit mode');
  if (cv.editor.kind !== 'text' || cv.editor.seed.kind !== 'value') {
    throw new Error('expected text edit');
  }
  expect(cv.editor.jsonCanonical).toBe(false);
  expect(cv.editor.seed.text).toBe('{"n":12345678901234567890,"a":[1,2]}');
});

test('submitEdit with an untouched draft stages nothing and pops back to view', () => {
  const store = editFixture(true);
  store.getState().beginEdit();
  const cv = store.getState().inspector;
  if (cv?.kind !== 'cell' || cv.mode !== 'edit') throw new Error('expected edit mode');
  if (cv.editor.kind !== 'text') throw new Error('expected text edit');
  store.getState().submitEdit(cv.editor.seed);
  expect(store.getState().mode).toBe('normal'); // no confirm staged
  expect(store.getState().inspector).toMatchObject({ kind: 'cell', mode: 'view' });
  expect(store.getState().notice).toBe('no change');
});

test('submitEdit rejects malformed JSON on a jsonCanonical column, keeping the draft', () => {
  const store = editFixture(true);
  store.getState().beginEdit();
  store.getState().submitEdit({ kind: 'value', text: '{oops' });
  expect(store.getState().mode).toBe('normal'); // no confirm staged
  expect(store.getState().inspector).toMatchObject({ kind: 'cell', mode: 'edit' });
  expect(store.getState().error?.message).toContain('JSON');
});

test('submitEdit stages a changed, valid draft as an update confirm', () => {
  const store = editFixture(true);
  store.getState().beginEdit();
  store.getState().submitEdit({ kind: 'value', text: '{"a": 2}' });
  expect(store.getState().mode).toBe('confirm');
  // The fake source can't render a dialect preview → the readable fallback.
  expect(store.getState().pending?.statement).toContain('update docs set payload');
});

test('submitEdit targets the cell the edit was seeded from, not the live cursor', () => {
  // The grid under the overlay stays mouse-reachable, so the cursor can move
  // mid-edit; the staged UPDATE must still hit the original column and row.
  const store = editFixture(true);
  store.getState().beginEdit();
  store.setState({ gridCol: 0, gridRow: 99 }); // simulate a click elsewhere
  store.getState().submitEdit({ kind: 'value', text: '{"a": 2}' });
  expect(store.getState().pending?.statement).toContain('set payload');
  expect(store.getState().pending?.statement).toContain('where id=1');
});

test('leaving the edit clears a stale validation error', () => {
  const store = editFixture(true);
  store.getState().beginEdit();
  store.getState().submitEdit({ kind: 'value', text: '{oops' }); // sets the validation error
  store.getState().cancelEdit(); // esc back to view
  expect(store.getState().error).toBeNull();
});

test('a plain column keeps save-always semantics — an untouched draft still stages', () => {
  // Deliberate re-saves (e.g. to fire ON UPDATE triggers) must keep working on
  // non-canonical columns; the no-op skip exists only where the seed's layout
  // is the editor's own reformatting.
  const store = editFixture(false);
  store.getState().beginEdit();
  const cv = store.getState().inspector;
  if (cv?.kind !== 'cell' || cv.mode !== 'edit') throw new Error('expected edit mode');
  if (cv.editor.kind !== 'text') throw new Error('expected text edit');
  store.getState().submitEdit(cv.editor.seed);
  expect(store.getState().mode).toBe('confirm');
});

test('a boolean cell edit saves a real boolean, not the draft text', async () => {
  // The regression this guards: drafts are text, and postgres.js serializes
  // ANY string bound to a boolean column as false — so editing a bool cell to
  // "true" silently saved false. The staged patch must carry a real boolean.
  const captured: RowPatch[] = [];
  const source: DataSource & RowEditable = {
    id: 'pg-fake',
    connect: async () => ok(undefined),
    disconnect: async () => {},
    ping: async () => true,
    capabilities: () => new CapabilitySet([Capability.RowEdit]),
    insert: async () => ({ affected: 1 }),
    update: async (_ref, _key, patch) => {
      captured.push(patch);
      return { affected: 1 };
    },
    delete: async () => ({ affected: 1 }),
  };
  const profile: ConnectionProfile = { id: 'pg', name: 'PG', driver: 'postgres', options: {} };
  const store = createAppStore({
    connectionService: {
      readPassword: async () => ok(null),
      list: async () => [profile],
      open: async () => ok(source),
      save: async () => {},
      remove: async () => {},
    },
    initial: profile,
  });
  await store.getState().init();
  store.setState({
    current: { name: 't', kind: 'table' },
    result: {
      shape: 'tabular',
      columns: [{ name: 'id' }, { name: 'flag' }],
      rows: [[1, false]],
      truncated: false,
    },
    pkColumns: ['id'],
    gridRow: 0,
    gridCol: 1,
  });

  store.getState().beginEdit();
  const cv = store.getState().inspector;
  if (cv?.kind !== 'cell' || cv.mode !== 'edit') throw new Error('expected edit mode');
  if (cv.editor.kind !== 'text' || cv.editor.seed.kind !== 'value') {
    throw new Error('expected text edit');
  }
  expect(cv.editor.seed.text).toBe('false');
  store.getState().submitEdit({ kind: 'value', text: 'true' });
  expect(store.getState().mode).toBe('confirm');
  await store.getState().confirmPending();
  expect(captured).toEqual([[{ column: 'flag', value: true }]]);

  // A NULL cell has no value to infer from — the describe-declared valueKind
  // must carry the conversion instead.
  store.setState({
    current: { name: 't', kind: 'table' },
    result: {
      shape: 'tabular',
      columns: [{ name: 'id' }, { name: 'flag' }],
      rows: [[1, null]],
      truncated: false,
    },
    structure: {
      ref: { name: 't', kind: 'table' },
      detail: [
        {
          kind: 'columns',
          columns: [
            { name: 'id', dataType: 'integer', nullable: false, isPrimaryKey: true },
            {
              name: 'flag',
              dataType: 'boolean',
              nullable: true,
              isPrimaryKey: false,
              valueKind: 'boolean',
            },
          ],
        },
      ],
    },
    pkColumns: ['id'],
    gridRow: 0,
    gridCol: 1,
    mode: 'normal',
    error: null,
  });
  store.getState().beginEdit();
  const boolEdit = store.getState().inspector;
  if (
    boolEdit?.kind !== 'cell' ||
    boolEdit.mode !== 'edit' ||
    boolEdit.editor.kind !== 'choice'
  ) {
    throw new Error('expected boolean choices');
  }
  expect(boolEdit.editor.choices.map((choice) => choice.value)).toEqual([
    null,
    false,
    true,
  ]);
  store.getState().selectCellChoice(2);
  store.getState().applyCellChoice();
  await store.getState().confirmPending();
  expect(captured[1]).toEqual([{ column: 'flag', value: true }]);

  // A describe WITHOUT the marker (schemaless sources infer columns by
  // sampling) must NOT read as "declared non-boolean" — openObject always
  // caches a structure, so this is the normal Mongo path, and the edited
  // value's own type must still carry the conversion.
  store.setState({
    current: { name: 't', kind: 'table' },
    result: {
      shape: 'tabular',
      columns: [{ name: 'id' }, { name: 'flag' }],
      rows: [[1, false]],
      truncated: false,
    },
    structure: {
      ref: { name: 't', kind: 'table' },
      detail: [
        {
          kind: 'columns',
          columns: [
            { name: 'id', dataType: 'number', nullable: false, isPrimaryKey: true },
            { name: 'flag', dataType: 'boolean', nullable: true, isPrimaryKey: false },
          ],
        },
      ],
    },
    pkColumns: ['id'],
    gridRow: 0,
    gridCol: 1,
    mode: 'normal',
    error: null,
  });
  store.getState().beginEdit();
  store.getState().submitEdit({ kind: 'value', text: 'true' });
  await store.getState().confirmPending();
  expect(captured[2]).toEqual([{ column: 'flag', value: true }]);
});

test('a dependents-blocked DROP escalates to a CASCADE confirm, then runs it', async () => {
  // A Postgres-shaped fake: the plain DROP raises SQLSTATE 2BP01; the CASCADE
  // retry succeeds. cascadeRetry reuses the real dialect so the wiring is exercised
  // end-to-end (executeQuery's danger guard → confirm → failure → CASCADE confirm).
  const dialect = new PostgresDialect();
  const executed: string[] = [];
  const okResult: ResultSet = {
    shape: 'tabular',
    columns: [],
    rows: [],
    affected: 0,
    truncated: false,
  };
  const source: DataSource & Queryable & DdlScriptable = {
    id: 'pg-fake',
    connect: async () => ok(undefined),
    disconnect: async () => {},
    ping: async () => true,
    capabilities: () => new CapabilitySet([Capability.Query, Capability.DdlScript]),
    execute: async (query) => {
      executed.push(query.text);
      if (/\bdrop\b/i.test(query.text) && !/\bcascade\b/i.test(query.text)) {
        throw new QueryError('cannot drop table widget because other objects depend on it', {
          code: '2BP01',
          detail: 'view order_summary depends on table widget',
        });
      }
      return okResult;
    },
    dropStatement: (ref) => dialect.dropQuery(ref)?.text ?? null,
    cascadeRetry: (sql, error) => dialect.cascadeDrop(sql, error),
  };
  const profile: ConnectionProfile = { id: 'pg', name: 'PG', driver: 'postgres', options: {} };
  const store = createAppStore({
    connectionService: {
      readPassword: async () => ok(null),
      list: async () => [profile],
      open: async () => ok(source),
      save: async () => {},
      remove: async () => {},
    },
    initial: profile,
  });
  await store.getState().init();

  store.getState().setQuery('DROP TABLE "public"."widget";');
  await store.getState().executeQuery(); // DROP is destructive → first confirm
  expect(store.getState().mode).toBe('confirm');
  expect(store.getState().pending?.title).toContain('irreversible');
  expect(store.getState().pending?.tone).toBe('danger');

  await store.getState().confirmPending(); // runs the DROP → 2BP01 → CASCADE confirm
  expect(store.getState().mode).toBe('confirm');
  expect(store.getState().pending?.statement).toContain('CASCADE'); // exact SQL echoed
  expect(store.getState().pending?.details).toContain('view order_summary'); // names the casualty

  await store.getState().confirmPending(); // runs the CASCADE retry → succeeds
  expect(executed.some((s) => /CASCADE/i.test(s))).toBe(true);
  expect(store.getState().mode).toBe('normal');
  expect(store.getState().pending).toBeNull();
});

test('a still-referenced delete fails worded for a human; ! opens its details', async () => {
  // A Postgres-shaped fake: delete raises SQLSTATE 23503 ("still referenced");
  // explainWriteError reuses the real dialect so the wiring is exercised
  // end-to-end (confirm → failure → classified one-liner → details overlay).
  const dialect = new PostgresDialect();
  const fkError = new QueryError(
    'update or delete on table "evidence_cards" violates foreign key constraint "insight_card_evidence_cards_evidence_card_id_fkey" on table "insight_card_evidence_cards"',
    {
      code: '23503',
      detail: 'Key (id)=(1) is still referenced from table "insight_card_evidence_cards".',
    },
  );
  const source: DataSource & RowEditable & WriteErrorExplainable = {
    id: 'pg-fake',
    connect: async () => ok(undefined),
    disconnect: async () => {},
    ping: async () => true,
    capabilities: () => new CapabilitySet([Capability.RowEdit]),
    insert: async () => ({ affected: 1 }),
    update: async () => ({ affected: 1 }),
    delete: async () => {
      throw fkError;
    },
    explainWriteError: (e) => dialect.explainWriteError(e),
  };
  const profile: ConnectionProfile = { id: 'pg', name: 'PG', driver: 'postgres', options: {} };
  const store = createAppStore({
    connectionService: {
      readPassword: async () => ok(null),
      list: async () => [profile],
      open: async () => ok(source),
      save: async () => {},
      remove: async () => {},
    },
    initial: profile,
  });
  await store.getState().init();
  store.setState({
    current: { name: 'evidence_cards', kind: 'table' },
    result: { shape: 'tabular', columns: [{ name: 'id' }], rows: [[1]], truncated: false },
    pkColumns: ['id'],
    gridRow: 0,
    surface: 'browse',
    error: null,
  });

  store.getState().beginDelete();
  expect(store.getState().mode).toBe('confirm');
  await store.getState().confirmPending();

  const failure = store.getState().error;
  expect(failure?.message).toBe(
    'cannot delete: row is still referenced by "insight_card_evidence_cards" — key (id)=(1)',
  );
  expect(failure?.code).toBe('23503');
  expect(failure?.detail).toContain('still referenced from table');
  expect(failure?.raw).toContain('violates foreign key constraint');

  // A fresh failure pops its dialog; esc dismisses it, keeping the error.
  expect(errorShowing(store.getState())).toBe(true);
  store.getState().setErrorDetails(false);
  expect(errorShowing(store.getState())).toBe(false);
  expect(store.getState().error).toEqual(failure ?? null);
  store.getState().setErrorDetails(true);
  expect(errorShowing(store.getState())).toBe(true);
});

test('a non-Queryable source gates off the SQL editor and NL→SQL', async () => {
  // fakeSource has no execute() → not Queryable (like Mongo/Redis).
  const generator: SqlGenerator = {
    generate: async () => ({ sql: 'SELECT 1', explanation: '' }),
  };
  const profile: ConnectionProfile = {
    id: 'kv',
    name: 'KV',
    driver: 'redis',
    options: {},
  };
  const store = createAppStore({
    connectionService: serviceFor(profile),
    generator,
    initial: profile,
  });
  await store.getState().init();

  expect(store.getState().queryable).toBe(false);
  // NL→SQL needs the Query capability to run, so it's hidden even with a generator.
  expect(store.getState().nlAvailable).toBe(false);

  // Pressing `:` (focusPane 'editor') is inert — the editor pane never activates
  // for a non-SQL source.
  store.getState().focusPane('editor');
  expect(store.getState().focus).not.toBe('editor');
  expect(store.getState().error?.message).toContain('does not support SQL');
});

// ── remove connection ──

/** A service whose remove/list share one mutable list, so a removal is observable
 *  in the next list() the way the real YAML repo behaves. */
const mutableService = (initial: ConnectionProfile[]): ConnectionService => {
  let profiles = [...initial];
  return {
    readPassword: async () => ok(null),
    list: async () => [...profiles],
    open: async () => ok(fakeSource),
    save: async () => {},
    remove: async (id) => {
      profiles = profiles.filter((p) => p.id !== id);
    },
  };
};

test('beginRemoveConnection stages a danger confirm naming the cursor connection', async () => {
  const a: ConnectionProfile = { id: 'a', name: 'Local PG', driver: 'postgres', options: {} };
  const b: ConnectionProfile = { id: 'b', name: 'Staging', driver: 'mysql', options: {} };
  const store = createAppStore({ connectionService: mutableService([a, b]) });
  await store.getState().init(); // no `initial` → two inactive connection roots, cursor at 0

  store.getState().beginRemoveConnection();

  expect(store.getState().mode).toBe('confirm');
  expect(store.getState().pending?.title).toContain('Local PG');
  expect(store.getState().pending?.tone).toBe('danger');
});

test('confirming the remove deletes only that profile and leaves confirm mode', async () => {
  const a: ConnectionProfile = { id: 'a', name: 'Local PG', driver: 'postgres', options: {} };
  const b: ConnectionProfile = { id: 'b', name: 'Staging', driver: 'mysql', options: {} };
  const store = createAppStore({ connectionService: mutableService([a, b]) });
  await store.getState().init();

  store.getState().beginRemoveConnection(); // cursor on 'a'
  await store.getState().confirmPending();

  const s = store.getState();
  expect(s.profiles.map((p) => p.id)).toEqual(['b']);
  expect(s.mode).toBe('normal');
  expect(s.pending).toBeNull();
});

test('beginRemoveConnection is a no-op when the cursor is not on a connection row', async () => {
  const a: ConnectionProfile = { id: 'a', name: 'Local PG', driver: 'postgres', options: {} };
  const store = createAppStore({ connectionService: mutableService([a]) });
  await store.getState().init();
  store.setState({ treeIndex: 999 }); // past the last row → no connection under the cursor

  store.getState().beginRemoveConnection();

  expect(store.getState().mode).toBe('normal');
  expect(store.getState().pending).toBeNull();
});

// ── save connection: editing the active profile must rebuild its live source ──

/** A service that records the options each open() received and applies save()
 *  to a mutable list, so a post-save reconnect is observable. */
const editableService = (initial: ConnectionProfile) => {
  let profiles = [initial];
  const opened: unknown[] = [];
  const service: ConnectionService = {
    readPassword: async () => ok(null),
    list: async () => [...profiles],
    open: async (p) => {
      opened.push(p.options.database);
      return ok(fakeSource);
    },
    save: async (p) => {
      profiles = profiles.some((x) => x.id === p.id)
        ? profiles.map((x) => (x.id === p.id ? p : x))
        : [...profiles, p];
    },
    remove: async () => {},
  };
  return { service, opened };
};

test('saving an edit to the ACTIVE connection reconnects with the new options', async () => {
  const a: ConnectionProfile = { id: 'a', name: 'M', driver: 'mongodb', options: { database: 'oops(' } };
  const { service, opened } = editableService(a);
  const store = createAppStore({ connectionService: service, initial: a });
  await store.getState().init();
  expect(opened).toEqual(['oops(']);

  await store.getState().saveConnection({ ...a, options: { database: 'fixed' } }, null);

  // The live source was rebuilt from the edited profile — not left stale.
  expect(opened).toEqual(['oops(', 'fixed']);
  expect(store.getState().activeId).toBe('a');
});

test('saving an edit to an INACTIVE connection leaves the live one untouched', async () => {
  const a: ConnectionProfile = { id: 'a', name: 'M', driver: 'mongodb', options: { database: 'live' } };
  const b: ConnectionProfile = { id: 'b', name: 'N', driver: 'mongodb', options: { database: 'other' } };
  const { service, opened } = editableService(a);
  const store = createAppStore({ connectionService: service, initial: a });
  await store.getState().init();

  await store.getState().saveConnection(b, null);

  expect(opened).toEqual(['live']); // no reconnect
  expect(store.getState().activeId).toBe('a');

  // The cursor lands on the saved connection, ready for ⏎ to connect it.
  const s = store.getState();
  const row = s.treeRows()[s.treeIndex];
  expect(row?.type === 'connection' && row.id === 'b').toBe(true);
});

// ── editor: completion toggle + caret-aware accept (ADR 0010) ──

const editorStore = () =>
  createAppStore({
    connectionService: serviceFor({ id: 'e', name: 'E', driver: 'sqlite', options: {} }),
  });

test('toggleCompletions flips the flag and clears candidates (gates selection/accept)', () => {
  const store = editorStore();
  store.setState({ completions: [{ value: 'name', kind: 'column' }], completionsOn: true });

  store.getState().toggleCompletions();
  expect(store.getState().completionsOn).toBe(false);
  expect(store.getState().completions).toEqual([]);

  store.getState().toggleCompletions();
  expect(store.getState().completionsOn).toBe(true);
});

test('acceptCompletion replaces the partial word AT the caret, keeping the tail', () => {
  const store = editorStore();
  // Caret sits right after "na", mid-statement — the tail " FROM t" must survive
  // (the old whole-text version would have replaced the trailing "t" instead).
  store.setState({ queryText: 'SELECT na FROM t', editorCaret: 9, completions: [{ value: 'name', kind: 'column' }], completionsOn: true });

  store.getState().acceptCompletion();

  expect(store.getState().queryText).toBe('SELECT name FROM t');
  expect(store.getState().editorCaret).toBe(11); // just past the inserted word
});

test('completion selection wraps and acceptCompletion uses the selected candidate', () => {
  const store = editorStore();
  store.setState({
    queryText: 'SEL',
    editorCaret: 3,
    completions: [
      { value: 'SELECT', kind: 'keyword' },
      { value: 'SELENIUM', kind: 'table' },
    ],
    completionIndex: 0,
  });

  store.getState().moveCompletion(-1);
  expect(store.getState().completionIndex).toBe(1);
  store.getState().acceptCompletion();
  expect(store.getState().queryText).toBe('SELENIUM');
});

test('dismissCompletions hides candidates without turning completion off', () => {
  const store = editorStore();
  store.setState({
    queryText: 'SEL',
    editorCaret: 3,
    completions: [{ value: 'SELECT', kind: 'keyword' }],
    completionsOn: true,
  });

  store.getState().dismissCompletions();

  expect(store.getState().completions).toEqual([]);
  expect(store.getState().completionsOn).toBe(true);
  expect(store.getState().queryText).toBe('SEL');
});

test('submitEditor accepts a visible completion instead of executing', () => {
  const store = editorStore();
  const executeQuery = mock(async () => {});
  store.setState({
    queryText: 'SEL',
    editorCaret: 3,
    completionsOn: true,
    completions: [{ value: 'SELECT', kind: 'keyword' }],
    executeQuery,
  });

  store.getState().submitEditor();

  expect(store.getState().queryText).toBe('SELECT');
  expect(executeQuery).not.toHaveBeenCalled();
});

test('submitEditor executes when no completion candidate is visible', () => {
  const store = editorStore();
  const executeQuery = mock(async () => {});
  store.setState({ completions: [], executeQuery });

  store.getState().submitEditor();

  expect(executeQuery).toHaveBeenCalledTimes(1);
});

test('restoring a committed filter returns to its prior page, sort, and focused cell', async () => {
  const rows = Array.from({ length: 150 }, (_, i) => [i + 1, `row-${i + 1}`]);
  const browsable = {
    ...fakeSource,
    browse: async (_ref: unknown, spec: BrowseSpec): Promise<ResultSet> => {
      const needle = spec.filter?.conditions[0]?.value ?? '';
      const matching = needle
        ? rows.filter((row) => String(row[1]).includes(needle))
        : rows;
      return {
        shape: 'tabular',
        columns: [{ name: 'id' }, { name: 'label' }],
        rows: matching.slice(spec.page.offset, spec.page.offset + spec.page.limit),
        truncated: false,
      };
    },
    count: async (_ref: unknown, filter?: BrowseSpec['filter']): Promise<number> => {
      const needle = filter?.conditions[0]?.value ?? '';
      return needle ? rows.filter((row) => String(row[1]).includes(needle)).length : rows.length;
    },
  } as unknown as DataSource;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const store = createAppStore({
    connectionService: { ...serviceFor(profile), open: async () => ok(browsable) },
  });
  await store.getState().connectProfile(profile);

  const priorPage = { offset: 100, limit: 20 };
  const priorSort = { column: 'label', direction: 'asc' } as const;
  store.setState({
    current: { name: 'items', kind: 'table' },
    focus: 'grid',
    surface: 'browse',
    page: priorPage,
    sort: priorSort,
    filter: null,
    result: {
      shape: 'tabular',
      columns: [{ name: 'id' }, { name: 'label' }],
      rows: rows.slice(priorPage.offset, priorPage.offset + priorPage.limit),
      truncated: false,
    },
    total: rows.length,
    gridRow: 7,
    gridCol: 1,
  });

  await store.getState().commitFilter('148');
  expect(store.getState().filter?.conditions[0]?.value).toBe('148');
  expect(store.getState().gridRow).toBe(0);

  await store.getState().restoreFilter();

  const restored = store.getState();
  expect(restored.filter).toBeNull();
  expect(restored.page).toEqual(priorPage);
  expect(restored.sort).toEqual(priorSort);
  expect(restored.gridRow).toBe(7);
  expect(restored.gridCol).toBe(1);
  expect(restored.result?.rows[7]).toEqual([108, 'row-108']);
  expect(restored.filterReturnPoint).toBeNull();
});

test('a stale slow browse cannot overwrite a newer navigation (nav epoch)', async () => {
  let releaseSlow = (): void => {};
  const slowGate = new Promise<void>((r) => (releaseSlow = r));
  const browsable = {
    ...fakeSource,
    browse: async (_ref: unknown, spec: { filter?: { conditions: Array<{ value: string }> } }): Promise<ResultSet> => {
      const v = spec.filter?.conditions[0]?.value ?? '';
      if (v === 'slow') await slowGate;
      return { shape: 'tabular', columns: [{ name: 'label' }], rows: [[v.toUpperCase()]], truncated: false };
    },
    count: async () => 1,
  } as unknown as DataSource;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const store = createAppStore({
    connectionService: { ...serviceFor(profile), open: async () => ok(browsable) },
  });
  await store.getState().connectProfile(profile);
  store.setState({
    current: { name: 't', kind: 'table' },
    focus: 'grid',
    result: { shape: 'tabular', columns: [{ name: 'label' }], rows: [['x']], truncated: false },
  });

  const slow = store.getState().commitFilter('slow');
  const fast = store.getState().commitFilter('fast');
  await fast;
  releaseSlow(); // the abandoned navigation resolves AFTER the newer one
  await slow;

  const s = store.getState();
  expect(s.result?.rows).toEqual([['FAST']]);
  expect(s.filter?.conditions[0]?.value).toBe('fast');
  expect(s.error).toBeNull();
  expect(s.loading).toBe(false);
});

// ── results refresh (`r` in the grid): re-fetch by the current state ──

test('refreshBrowse re-fetches the same page/sort/filter window and keeps the cursor', async () => {
  const specs: BrowseSpec[] = [];
  let label = 'before';
  const browsable = {
    ...fakeSource,
    browse: async (_ref: unknown, spec: BrowseSpec): Promise<ResultSet> => {
      specs.push(spec);
      return {
        shape: 'tabular',
        columns: [{ name: 'id' }, { name: 'label' }],
        rows: [[1, label], [2, label]],
        truncated: false,
      };
    },
    count: async () => 2,
  } as unknown as DataSource;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const store = createAppStore({
    connectionService: { ...serviceFor(profile), open: async () => ok(browsable) },
  });
  await store.getState().connectProfile(profile);

  const page = { offset: 100, limit: 100 };
  const sort = { column: 'label', direction: 'desc' } as const;
  const filter: Filter = { conditions: [{ column: 'label', op: 'contains', value: 'row' }] };
  store.setState({
    current: { name: 'items', kind: 'table' },
    surface: 'browse',
    page,
    sort,
    filter,
    pkColumns: ['id'],
    result: {
      shape: 'tabular',
      columns: [{ name: 'id' }, { name: 'label' }],
      rows: [[1, 'before'], [2, 'before']],
      truncated: false,
    },
    total: 2,
    gridRow: 1,
    gridCol: 1,
  });

  label = 'after';
  await store.getState().refreshBrowse();

  const s = store.getState();
  expect(specs.at(-1)).toEqual({ page, sort, filter, stableKey: ['id'] });
  expect(s.result?.rows).toEqual([[1, 'after'], [2, 'after']]);
  expect(s.page).toEqual(page);
  expect(s.sort).toEqual(sort);
  expect(s.filter).toEqual(filter);
  expect(s.gridRow).toBe(1); // cursor kept, not reset to 0
  expect(s.gridCol).toBe(1);
});

test('refreshQuery re-runs the read statement in place, leaving the editor draft alone', async () => {
  const executed: string[] = [];
  let rows: ResultSet['rows'] = [[1], [2], [3]];
  const source = {
    ...fakeSource,
    capabilities: () => new CapabilitySet([Capability.Query]),
    execute: async (query: { text: string }): Promise<ResultSet> => {
      executed.push(query.text);
      return { shape: 'tabular', columns: [{ name: 'n' }], rows, truncated: false };
    },
  } as unknown as DataSource;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const store = createAppStore({
    connectionService: { ...serviceFor(profile), open: async () => ok(source) },
  });
  await store.getState().connectProfile(profile);

  store.getState().setQuery('select n from t');
  await store.getState().executeQuery();
  expect(store.getState().surface).toBe('query');

  // The user has moved the cursor and started drafting new SQL — refresh must
  // touch neither.
  store.setState({ gridRow: 2 });
  store.getState().setQuery('select a fresh draft');
  rows = [[9]];
  await store.getState().refreshQuery();

  const s = store.getState();
  expect(executed).toEqual(['select n from t', 'select n from t']);
  expect(s.result?.rows).toEqual([[9]]);
  expect(s.total).toBe(1);
  expect(s.gridRow).toBe(0); // clamped to the shrunk result
  expect(s.queryText).toBe('select a fresh draft'); // draft untouched
  expect(s.statement).toBe('select n from t'); // echo unchanged
});

test('cancelQuery aborts the port request, keeps the old grid, and ignores a late result', async () => {
  const pending: Array<{
    signal: AbortSignal | undefined;
    resolve: (result: ResultSet) => void;
  }> = [];
  const source = {
    ...fakeSource,
    capabilities: () => new CapabilitySet([Capability.Query]),
    execute: async (_query: unknown, signal?: AbortSignal): Promise<ResultSet> =>
      new Promise((resolve) => pending.push({ signal, resolve })),
  } as unknown as DataSource;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const store = createAppStore({
    connectionService: { ...serviceFor(profile), open: async () => ok(source) },
  });
  await store.getState().connectProfile(profile);
  const oldResult: ResultSet = {
    shape: 'tabular',
    columns: [{ name: 'old' }],
    rows: [['kept']],
    truncated: false,
  };
  store.setState({ result: oldResult, current: { name: 'items', kind: 'table' } });
  store.getState().setQuery('select slow');

  const run = store.getState().executeQuery();
  expect(store.getState().mode).toBe('querying');
  expect(store.getState().queryActivity?.statement).toBe('select slow');
  expect(store.getState().result).toBe(oldResult);

  store.getState().cancelQuery();
  expect(pending[0]?.signal?.aborted).toBe(true);
  expect(store.getState().mode).toBe('normal');
  expect(store.getState().notice).toBe('query cancelled');

  pending[0]?.resolve({
    shape: 'tabular',
    columns: [{ name: 'late' }],
    rows: [['wrong']],
    truncated: false,
  });
  await run;
  expect(store.getState().result).toBe(oldResult);
  expect(store.getState().surface).toBe('browse');
});

test('a replacement query revokes the first request so only the newest result lands', async () => {
  const pending: Array<{
    signal: AbortSignal | undefined;
    resolve: (result: ResultSet) => void;
  }> = [];
  const source = {
    ...fakeSource,
    capabilities: () => new CapabilitySet([Capability.Query]),
    execute: async (_query: unknown, signal?: AbortSignal): Promise<ResultSet> =>
      new Promise((resolve) => pending.push({ signal, resolve })),
  } as unknown as DataSource;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const store = createAppStore({
    connectionService: { ...serviceFor(profile), open: async () => ok(source) },
  });
  await store.getState().connectProfile(profile);

  store.getState().setQuery('select first');
  const first = store.getState().executeQuery();
  store.getState().setQuery('select second');
  const second = store.getState().executeQuery();
  expect(pending[0]?.signal?.aborted).toBe(true);

  pending[1]?.resolve({
    shape: 'tabular',
    columns: [{ name: 'value' }],
    rows: [['newest']],
    truncated: false,
  });
  await second;
  pending[0]?.resolve({
    shape: 'tabular',
    columns: [{ name: 'value' }],
    rows: [['stale']],
    truncated: false,
  });
  await first;

  expect(store.getState().result?.rows).toEqual([['newest']]);
  expect(store.getState().statement).toBe('select second');
  expect(store.getState().queryActivity).toBeNull();
});

test('refreshQuery refuses to re-run a write — a notice points back to the editor', async () => {
  const executed: string[] = [];
  const source = {
    ...fakeSource,
    capabilities: () => new CapabilitySet([Capability.Query]),
    execute: async (query: { text: string }): Promise<ResultSet> => {
      executed.push(query.text);
      return { shape: 'tabular', columns: [], rows: [], affected: 1, truncated: false };
    },
  } as unknown as DataSource;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const store = createAppStore({
    connectionService: { ...serviceFor(profile), open: async () => ok(source) },
  });
  await store.getState().connectProfile(profile);

  store.getState().setQuery('insert into t (n) values (1)'); // qualified → no confirm
  await store.getState().executeQuery();
  expect(executed.length).toBe(1);

  await store.getState().refreshQuery();

  expect(executed.length).toBe(1); // the INSERT did NOT run again
  expect(store.getState().notice).toContain('editor');
});

const storeWithRejectedQuery = async (generator: SqlGenerator) => {
  const source = {
    ...fakeSource,
    capabilities: () => new CapabilitySet([Capability.Query]),
    execute: async () => {
      throw new Error('no such column: totl');
    },
  } as unknown as DataSource;
  const profile: ConnectionProfile = { id: 'x', name: 'X', driver: 'sqlite', options: {} };
  const store = createAppStore({
    connectionService: { ...serviceFor(profile), open: async () => ok(source) },
    generator,
    initial: profile,
  });
  await store.getState().init();
  store.getState().setQuery('SELECT totl FROM orders');
  await store.getState().executeQuery();
  return store;
};

test('a hand-written database failure is repaired without borrowing NL history', async () => {
  const seen: SqlDraftInput[] = [];
  const generator: SqlGenerator = {
    generate: async (input) => {
      seen.push(input);
      return { sql: 'SELECT total FROM orders', explanation: 'reads total from orders' };
    },
  };
  const store = await storeWithRejectedQuery(generator);
  store.setState({ nlHistory: ['delete all users'] });

  const failed = store.getState();
  expect(failed.queryFailure).toEqual({
    statement: 'SELECT totl FROM orders',
    databaseError: 'no such column: totl',
  });
  expect(failed.assistantError).toBeNull();

  await store.getState().repairFailedQuery();

  const s = store.getState();
  expect(seen[0]?.task).toEqual({
    kind: 'repair',
    statement: 'SELECT totl FROM orders',
    databaseError: 'no such column: totl',
  });
  expect(seen).toHaveLength(1);
  expect(s.queryText).toBe('SELECT total FROM orders');
  expect(s.queryFailure).toBeNull();
  expect(s.assistantKind).toBe('read');
  expect(s.result).toBeNull();
});

test('editing a rejected statement invalidates its repair command', async () => {
  let calls = 0;
  const generator: SqlGenerator = {
    generate: async () => {
      calls += 1;
      return { sql: 'SELECT 1', explanation: '' };
    },
  };
  const store = await storeWithRejectedQuery(generator);

  store.getState().setQuery('SELECT total FROM orders');
  await store.getState().repairFailedQuery();

  expect(store.getState().queryFailure).toBeNull();
  expect(calls).toBe(0);
});

test('a provider failure keeps the database failure available for an explicit retry', async () => {
  let calls = 0;
  const generator: SqlGenerator = {
    generate: async () => {
      calls += 1;
      if (calls === 1) throw new Error('provider unavailable');
      return { sql: 'SELECT total FROM orders', explanation: 'reads total from orders' };
    },
  };
  const store = await storeWithRejectedQuery(generator);
  const failure = store.getState().queryFailure;

  await store.getState().repairFailedQuery();

  expect(store.getState().assistantError).toBe('provider unavailable');
  expect(store.getState().queryFailure).toEqual(failure);

  await store.getState().repairFailedQuery();

  expect(calls).toBe(2);
  expect(store.getState().queryText).toBe('SELECT total FROM orders');
  expect(store.getState().queryFailure).toBeNull();
  expect(store.getState().assistantError).toBeNull();
});
