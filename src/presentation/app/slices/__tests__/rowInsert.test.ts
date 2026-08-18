import { expect, test } from 'bun:test';
import {
  filteredEnumChoices,
  insertPatch,
  type RowInsertDraft,
} from '../rowInsert.ts';
import type { ColumnDef } from '../../../../domain/datasource/schema.ts';

const column = (name: string, overrides: Partial<ColumnDef> = {}): ColumnDef => ({
  name,
  dataType: 'text',
  nullable: true,
  isPrimaryKey: false,
  ...overrides,
});

const draft = (
  fields: RowInsertDraft['fields'],
  index = 0,
): RowInsertDraft => ({
  ref: { name: 'items', kind: 'table' },
  fields,
  index,
  error: null,
});

const user = (column: ColumnDef, input: RowInsertDraft['fields'][number]['input']) => ({
  column,
  source: { kind: 'user' as const },
  input,
});

test('insertPatch keeps omission, NULL, empty text, and typed values distinct', () => {
  const result = insertPatch(draft([
    user(column('generated_id'), { kind: 'omit' }),
    user(column('note'), { kind: 'null' }),
    user(column('label'), { kind: 'value', text: '' }),
    user(column('enabled', { valueKind: 'boolean' }), { kind: 'value', text: 'TRUE' }),
    user(column('payload', { jsonKind: 'canonical' }), { kind: 'value', text: '{"a":1}' }),
  ]));

  expect(result).toEqual({
    ok: true,
    value: [
      { column: 'note', value: null },
      { column: 'label', value: '' },
      { column: 'enabled', value: true },
      { column: 'payload', value: '{"a":1}' },
    ],
  });
});

test('insertPatch rejects invalid declared values before staging a write', () => {
  expect(insertPatch(draft([
    user(column('required', { nullable: false }), { kind: 'null' }),
  ]))).toEqual({ ok: false, error: 'required does not accept NULL', index: 0 });

  expect(insertPatch(draft([
    user(column('status', { enumValues: ['open', 'closed'] }), { kind: 'value', text: 'other' }),
  ]))).toEqual({ ok: false, error: 'status must be one of: open, closed', index: 0 });

  expect(insertPatch(draft([
    user(column('payload', { jsonKind: 'verbatim' }), { kind: 'value', text: '{' }),
  ]))).toEqual({ ok: false, error: 'payload is not valid JSON', index: 0 });

  expect(insertPatch(draft([
    user(column('enabled', { valueKind: 'boolean' }), { kind: 'value', text: 'yes' }),
  ]))).toEqual({ ok: false, error: 'enabled must be true or false', index: 0 });
});

test('insertPatch rejects an omitted required field at its exact index', () => {
  expect(insertPatch(draft([
    {
      column: column('id', { insertBehavior: { kind: 'default', expression: 'identity' } }),
      source: { kind: 'database' },
      input: { kind: 'omit' },
    },
    user(
      column('name', { nullable: false, insertBehavior: { kind: 'required' } }),
      { kind: 'omit' },
    ),
  ]))).toEqual({ ok: false, error: 'name is required', index: 1 });
});

test('filteredEnumChoices matches case-insensitively and keeps declaration order', () => {
  const values = ['in_progress', 'In_Progress-2', 'completed', ''];
  expect(filteredEnumChoices(values, '')).toEqual(values); // empty and blank = no filter
  expect(filteredEnumChoices(values, '   ')).toEqual(values);
  expect(filteredEnumChoices(values, 'progress')).toEqual(['in_progress', 'In_Progress-2']);
  expect(filteredEnumChoices(values, 'NOP')).toEqual([]);
});
