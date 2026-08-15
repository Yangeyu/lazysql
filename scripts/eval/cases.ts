/** Parse and validate the versioned NL→SQL case inventory. */

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import type { EvalDialect } from './targets.ts';

export type ExpectedSql = string | Readonly<Partial<Record<EvalDialect, string>>>;

export interface CaseBase {
  readonly id: string;
  readonly probes: string;
  readonly level: 'easy' | 'medium' | 'hard';
  readonly targets?: readonly EvalDialect[];
  readonly expected: ExpectedSql;
  readonly writeAssertion?: {
    readonly query: string;
    readonly delta: number;
    readonly affected: number;
  };
}

export type EvalCase = CaseBase & (
  | { readonly kind: 'generate'; readonly nl: string }
  | { readonly kind: 'repair'; readonly statement: string }
);

export interface CaseSet {
  readonly version: number;
  readonly targets: readonly EvalDialect[];
  readonly cases: readonly EvalCase[];
}

const DIALECTS: ReadonlySet<string> = new Set(['sqlite', 'postgres', 'mysql']);

const dialects = (value: unknown): readonly EvalDialect[] | null => {
  if (!Array.isArray(value) || value.length === 0) return null;
  const out: EvalDialect[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !DIALECTS.has(item)) return null;
    const dialect = item as EvalDialect;
    if (!out.includes(dialect)) out.push(dialect);
  }
  return out;
};

const expectedSql = (value: unknown): value is ExpectedSql => {
  if (typeof value === 'string') return true;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 && entries.every(([dialect, sql]) =>
    DIALECTS.has(dialect) && typeof sql === 'string'
  );
};

const isCase = (value: unknown): value is EvalCase => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  const assertion = item.writeAssertion;
  const validAssertion = assertion === undefined || (
    typeof assertion === 'object'
    && assertion !== null
    && !Array.isArray(assertion)
    && typeof (assertion as Record<string, unknown>).query === 'string'
    && typeof (assertion as Record<string, unknown>).delta === 'number'
    && typeof (assertion as Record<string, unknown>).affected === 'number'
  );
  return typeof item.id === 'string'
    && typeof item.probes === 'string'
    && (item.level === 'easy' || item.level === 'medium' || item.level === 'hard')
    && (item.targets === undefined || dialects(item.targets) !== null)
    && expectedSql(item.expected)
    && validAssertion
    && (
      (item.kind === 'generate' && typeof item.nl === 'string')
      || (item.kind === 'repair' && typeof item.statement === 'string')
    );
};

export const readCases = (path: string): CaseSet => {
  const raw = parse(readFileSync(path, 'utf8')) as {
    version?: unknown;
    targets?: unknown;
    cases?: readonly unknown[];
  };
  const targets = dialects(raw.targets);
  if (
    typeof raw.version !== 'number'
    || targets === null
    || !Array.isArray(raw.cases)
    || raw.cases.length === 0
  ) {
    throw new Error(`${path} is malformed — expected { version, targets, cases }`);
  }
  const ids = new Set<string>();
  const cases: EvalCase[] = [];
  for (const value of raw.cases) {
    if (!isCase(value) || ids.has(value.id)) {
      throw new Error(`${path} has an invalid or duplicate case`);
    }
    ids.add(value.id);
    cases.push(value);
  }
  return { version: raw.version, targets, cases };
};

export const casesFor = (
  caseSet: CaseSet,
  dialect: EvalDialect,
): readonly EvalCase[] => caseSet.cases.filter((item) =>
  item.targets === undefined || item.targets.includes(dialect)
);

export const expectedFor = (item: EvalCase, dialect: EvalDialect): string => {
  if (typeof item.expected === 'string') return item.expected;
  const expected = item.expected[dialect];
  if (expected === undefined) {
    throw new Error(`case ${item.id} has no expected SQL for ${dialect}`);
  }
  return expected;
};
