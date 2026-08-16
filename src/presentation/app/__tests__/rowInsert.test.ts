import { expect, mock, test } from 'bun:test';
import { createAppStore } from '../store.ts';
import { Capability, CapabilitySet } from '../../../domain/datasource/capabilities.ts';
import type { DataSource, EditPreviewable, RowEditable } from '../../../domain/datasource/DataSource.ts';
import type { ConnectionProfile } from '../../../domain/connection/ConnectionProfile.ts';
import type { ConnectionService } from '../../../application/ports/ConnectionService.ts';
import type { IdGenerator } from '../../../application/ports/IdGenerator.ts';
import { ok } from '../../../shared/Result.ts';

const ref = { name: 'items', kind: 'table' as const };
const schema = {
  ref,
  detail: [{
    kind: 'columns' as const,
    columns: [
      { name: 'id', dataType: 'integer', nullable: false, isPrimaryKey: true, insertBehavior: { kind: 'default' as const, expression: 'identity' } },
      { name: 'label', dataType: 'text', nullable: false, isPrimaryKey: false, insertBehavior: { kind: 'required' as const } },
      { name: 'note', dataType: 'text', nullable: true, isPrimaryKey: false },
    ],
  }],
};

const profile: ConnectionProfile = {
  id: 'insert-test',
  name: 'insert-test',
  driver: 'sqlite',
  options: { file: ':memory:' },
};

test('cancelling review and a failed write both return to the intact insert draft', async () => {
  const insert = mock(async () => {
    throw new Error('constraint failed');
  });
  const source = {
    id: 'insert-test',
    connect: async () => ok(undefined),
    disconnect: async () => {},
    ping: async () => true,
    capabilities: () => new CapabilitySet([
      Capability.Query,
      Capability.SchemaIntrospect,
      Capability.Browse,
      Capability.RowEdit,
    ]),
    execute: async () => ({ shape: 'tabular' as const, columns: [], rows: [], truncated: false }),
    introspect: async () => ({ objects: [ref] }),
    describe: async () => schema,
    browse: async () => ({ shape: 'tabular' as const, columns: [], rows: [], truncated: false }),
    count: async () => 0,
    insert,
    update: async () => ({ affected: 1 }),
    delete: async () => ({ affected: 1 }),
    previewInsert: () => `INSERT INTO "items" ("label") VALUES ('kept')`,
    previewUpdate: () => 'UPDATE',
    previewDelete: () => 'DELETE',
  } satisfies DataSource & RowEditable & EditPreviewable & Record<string, unknown>;
  const service: ConnectionService = {
    list: async () => [profile],
    open: async () => ok(source),
    save: async () => {},
    remove: async () => {},
  };
  const store = createAppStore({ connectionService: service, initial: profile });
  await store.getState().init();
  store.setState({ current: ref, structure: schema, surface: 'browse' });

  store.getState().beginInsert();
  expect(store.getState().rowInsert?.index).toBe(1); // first required field, not the defaulted id
  store.getState().moveInsertField(1);
  store.getState().setInsertFieldValue(1, 'kept');
  store.getState().moveInsertField(1);
  store.getState().setInsertFieldValue(1, 'kept after a late native event');
  expect(store.getState().rowInsert?.fields[2]?.input).toEqual({ kind: 'omit' });
  store.getState().moveInsertField(-1);
  store.getState().setInsertFieldValue(1, 'kept');
  store.getState().submitInsert();

  expect(store.getState().pending?.statement).toBe(
    `INSERT INTO "items" ("label") VALUES ('kept')`,
  );
  store.getState().cancelPending();
  expect(store.getState().mode).toBe('rowInsert');
  expect(store.getState().rowInsert?.fields[1]?.input).toEqual({ kind: 'value', text: 'kept' });

  store.getState().submitInsert();
  await store.getState().confirmPending();
  expect(insert).toHaveBeenCalledWith(ref, [{ column: 'label', value: 'kept' }]);
  expect(store.getState().mode).toBe('rowInsert');
  expect(store.getState().rowInsert?.fields[1]?.input).toEqual({ kind: 'value', text: 'kept' });
  expect(store.getState().rowInsert?.error).toBe('constraint failed');
});

test('Quick Add generates one stable program ID and binds a selected parent key', async () => {
  const account = { namespace: 'public', name: 'account', kind: 'table' as const };
  const user = { namespace: 'public', name: 'user', kind: 'table' as const };
  const relation = {
    from: account,
    columns: ['user_id'],
    to: user,
    refColumns: ['id'],
  };
  const accountSchema = {
    ref: account,
    detail: [{
      kind: 'columns' as const,
      columns: [
        {
          name: 'id',
          dataType: 'text',
          nullable: false,
          isPrimaryKey: true,
          insertBehavior: { kind: 'required' as const },
          idGeneration: {
            kind: 'randomText' as const,
            length: 32,
            alphabet: 'abc123',
          },
        },
        { name: 'user_id', dataType: 'text', nullable: false, isPrimaryKey: false, insertBehavior: { kind: 'required' as const } },
        { name: 'label', dataType: 'text', nullable: false, isPrimaryKey: false, insertBehavior: { kind: 'required' as const } },
      ],
    }],
  };
  const userSchema = {
    ref: user,
    detail: [{
      kind: 'columns' as const,
      columns: [
        { name: 'id', dataType: 'text', nullable: false, isPrimaryKey: true },
        { name: 'name', dataType: 'text', nullable: false, isPrimaryKey: false },
      ],
    }],
  };
  let previewed: readonly { readonly column: string; readonly value: unknown }[] = [];
  const source = {
    id: 'insert-test',
    connect: async () => ok(undefined),
    disconnect: async () => {},
    ping: async () => true,
    capabilities: () => new CapabilitySet([
      Capability.Query,
      Capability.SchemaIntrospect,
      Capability.Browse,
      Capability.RowEdit,
    ]),
    execute: async () => ({ shape: 'tabular' as const, columns: [], rows: [], truncated: false }),
    introspect: async () => ({ objects: [account, user] }),
    describe: async (target: typeof account | typeof user) =>
      target.name === 'user' ? userSchema : accountSchema,
    relations: async () => [relation],
    browse: async (target: typeof account | typeof user) =>
      target.name === 'user'
        ? {
            shape: 'tabular' as const,
            columns: [{ name: 'id' }, { name: 'name' }],
            rows: [['user-1', 'Ada'], ['user-2', 'Grace']],
            truncated: false,
          }
        : { shape: 'tabular' as const, columns: [], rows: [], truncated: false },
    count: async (target: typeof account | typeof user) => target.name === 'user' ? 2 : 0,
    insert: async () => ({ affected: 1 }),
    update: async () => ({ affected: 1 }),
    delete: async () => ({ affected: 1 }),
    previewInsert: (_target: typeof account, patch: typeof previewed) => {
      previewed = patch;
      return 'INSERT preview';
    },
    previewUpdate: () => 'UPDATE',
    previewDelete: () => 'DELETE',
  } as unknown as DataSource & RowEditable & EditPreviewable;
  const service: ConnectionService = {
    list: async () => [profile],
    open: async () => ok(source),
    save: async () => {},
    remove: async () => {},
  };
  const generate = mock(() => ok('generated-account-id'));
  const idGenerator: IdGenerator = { generate };
  const store = createAppStore({
    connectionService: service,
    initial: profile,
    idGenerator,
  });
  await store.getState().init();
  store.setState({
    current: account,
    structure: accountSchema,
    structureRelations: [relation],
    surface: 'browse',
  });

  store.getState().beginInsert();
  const generated = store.getState().rowInsert?.fields[0]?.input;
  expect(generated?.kind).toBe('bound');
  if (generated?.kind !== 'bound') throw new Error('program ID was not generated');
  expect(generated.value).toBe('generated-account-id');
  expect(generate).toHaveBeenCalledTimes(1);
  expect(generate).toHaveBeenCalledWith({
    kind: 'randomText',
    length: 32,
    alphabet: 'abc123',
  });
  expect(store.getState().rowInsert?.index).toBe(1);

  store.getState().setInsertFieldValue(1, 'invented-user-id');
  expect(store.getState().rowInsert?.fields[1]?.input).toEqual({ kind: 'omit' });
  await store.getState().activateInsertField();
  expect(store.getState().referencePicker?.searchColumn).toBe('name');
  store.getState().selectReferencePicker(1);
  await store.getState().chooseReference();
  expect(store.getState().rowInsert?.fields[1]).toMatchObject({
    input: { kind: 'bound', value: 'user-2' },
    display: 'Grace · user-2',
  });
  store.getState().moveInsertField(1);
  store.getState().setInsertFieldValue(2, 'new account');
  store.getState().submitInsert();

  expect(previewed).toEqual([
    { column: 'id', value: generated.value },
    { column: 'user_id', value: 'user-2' },
    { column: 'label', value: 'new account' },
  ]);
  store.getState().cancelPending();
  expect(store.getState().rowInsert?.fields[0]?.input).toEqual(generated);
  store.getState().submitInsert();
  expect(previewed[0]).toEqual({ column: 'id', value: generated.value });

  store.getState().cancelPending();
  store.setState({
    mode: 'normal',
    rowInsert: null,
    structure: {
      ...accountSchema,
      detail: [{
        kind: 'columns',
        columns: (accountSchema.detail[0]?.columns ?? []).map((column) =>
          column.name === 'id'
            ? { ...column, idGeneration: undefined }
            : column),
      }],
    },
  });
  store.getState().beginInsert();
  expect(store.getState().rowInsert).toBeNull();
  expect(store.getState().error?.message).toContain('declares no supported ID format');
  expect(generate).toHaveBeenCalledTimes(1);
});
