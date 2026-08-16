import { expect, test } from 'bun:test';
import type { Relation } from '../../../domain/datasource/schema.ts';
import { relationForInputNeed } from '../referencePicker.ts';

const relation = (
  namespace: string,
  columns: readonly string[],
): Relation => ({
  from: { namespace, name: 'account', kind: 'table' },
  columns,
  to: { namespace, name: 'user', kind: 'table' },
  refColumns: columns.map((column) => column.replace(/_id$/, '')),
});

test('resolves one quoted declared relation with positional composite columns', () => {
  const declared = relation('public', ['tenant_id', 'user_id']);
  expect(relationForInputNeed({
    table: '"public"."account"',
    columns: ['tenant_id', 'user_id'],
    question: 'Which user?',
  }, [declared, declared])).toEqual(declared);
});

test('rejects reordered composite columns instead of binding values to the wrong positions', () => {
  expect(relationForInputNeed({
    table: 'public.account',
    columns: ['user_id', 'tenant_id'],
    question: 'Which user?',
  }, [relation('public', ['tenant_id', 'user_id'])])).toBeNull();
});

test('rejects a bare child table that is ambiguous across schemas', () => {
  expect(relationForInputNeed({
    table: 'account',
    columns: ['user_id'],
    question: 'Which user?',
  }, [
    relation('public', ['user_id']),
    relation('internal', ['user_id']),
  ])).toBeNull();
});

test('keeps quoted identifier case significant', () => {
  expect(relationForInputNeed({
    table: '"public"."Account"',
    columns: ['user_id'],
    question: 'Which user?',
  }, [relation('public', ['user_id'])])).toBeNull();
});
