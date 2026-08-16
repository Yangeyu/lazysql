import { expect, test } from 'bun:test';
import { insertValueSources } from '../insert.ts';
import type { ColumnDef, Relation } from '../schema.ts';

const requiredId: ColumnDef = {
  name: 'id',
  dataType: 'text',
  nullable: false,
  isPrimaryKey: true,
  insertBehavior: { kind: 'required' },
  idGeneration: { kind: 'randomText', length: 32, alphabet: 'abc123' },
};

test('a required single-column primary ID is program-owned by its field constraint', () => {
  expect(insertValueSources([requiredId], [])).toEqual([{
    kind: 'program',
    constraint: { kind: 'randomText', length: 32, alphabet: 'abc123' },
  }]);
  expect(insertValueSources([{ ...requiredId, idGeneration: undefined }], [])).toEqual([{
    kind: 'program',
    constraint: null,
  }]);
});

test('database ownership and declared references outrank program generation', () => {
  expect(insertValueSources([{
    ...requiredId,
    insertBehavior: { kind: 'default', expression: 'generated_id()' },
  }], [])).toEqual([{ kind: 'database' }]);

  const relation: Relation = {
    from: { name: 'account', kind: 'table' },
    columns: ['id'],
    to: { name: 'user', kind: 'table' },
    refColumns: ['id'],
  };
  expect(insertValueSources([requiredId], [relation])).toEqual([{
    kind: 'reference',
    relation,
  }]);
});

test('composite primary keys remain explicit values', () => {
  const columns: ColumnDef[] = [
    requiredId,
    { ...requiredId, name: 'tenant_id' },
  ];
  expect(insertValueSources(columns, [])).toEqual([
    { kind: 'user' },
    { kind: 'user' },
  ]);
});
