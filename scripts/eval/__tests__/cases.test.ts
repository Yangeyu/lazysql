import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { casesFor, expectedFor, readCases } from '../cases.ts';

const cases = readCases(join(import.meta.dir, '..', 'cases.yaml'));

test('the checked-in case inventory declares the full SQL dialect matrix', () => {
  expect(cases.targets).toEqual(['sqlite', 'postgres', 'mysql']);
  expect(casesFor(cases, 'sqlite').length).toBeGreaterThan(16);
  expect(casesFor(cases, 'postgres').map((item) => item.id)).toEqual(
    casesFor(cases, 'mysql').map((item) => item.id),
  );
});

test('dialect-specific gold resolves without duplicating portable cases', () => {
  const active = cases.cases.find((item) => item.id === 'filter-equality')!;
  const monthly = cases.cases.find((item) => item.id === 'monthly-orders')!;
  const portable = cases.cases.find((item) => item.id === 'paid-orders')!;

  expect(expectedFor(active, 'postgres')).toContain('FALSE');
  expect(expectedFor(monthly, 'postgres')).toContain('to_char');
  expect(expectedFor(monthly, 'mysql')).toContain('date_format');
  expect(expectedFor(portable, 'sqlite')).toBe(expectedFor(portable, 'mysql'));
});
