import type { CellValue, ResultSet } from '../../domain/datasource/ResultSet.ts';
import type { Relation } from '../../domain/datasource/schema.ts';
import type { Page } from '../../domain/query/Query.ts';
import type { ReferenceInputNeed } from '../../application/ports/SqlGenerator.ts';

export const relationIdentity = (relation: Relation): string => [
  relation.from.namespace ?? '',
  relation.from.name,
  relation.columns.join('\u0000'),
  relation.to.namespace ?? '',
  relation.to.name,
  relation.refColumns.join('\u0000'),
].join('\u0001');

interface IdentifierPart {
  readonly value: string;
  readonly quoted: boolean;
}

const identifierParts = (value: string): IdentifierPart[] => {
  const parts: IdentifierPart[] = [];
  let current = '';
  let quote: '"' | '`' | null = null;
  let quoted = false;
  const push = (): void => {
    const part = quoted ? current : current.trim();
    if (part) parts.push({ value: part, quoted });
    current = '';
    quoted = false;
  };
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (quote) {
      if (character === quote) {
        if (value[index + 1] === quote) {
          current += quote;
          index += 1;
        } else quote = null;
      } else current += character;
      continue;
    }
    if (character === '"' || character === '`') {
      quote = character;
      quoted = true;
    } else if (character === '.') {
      push();
    } else current += character;
  }
  push();
  return parts;
};

const partMatches = (declared: string | undefined, requested?: IdentifierPart): boolean =>
  declared !== undefined && requested !== undefined && (
    requested.quoted
      ? declared === requested.value
      : declared.toLowerCase() === requested.value.toLowerCase()
  );

/** Resolve a provider request only when it names one declared relation exactly.
 * Composite child columns are positional; a bare table name that is ambiguous
 * across schemas is rejected instead of binding the first catalog match. */
export const relationForInputNeed = (
  need: ReferenceInputNeed,
  relations: readonly Relation[],
): Relation | null => {
  const tableParts = identifierParts(need.table);
  const requestedColumns = need.columns.map(identifierParts);
  const uniqueRelations = [
    ...new Map(relations.map((relation) => [relationIdentity(relation), relation])).values(),
  ];
  const matches = uniqueRelations.filter((relation) => {
    const tableMatches = tableParts.length === 1
      ? partMatches(relation.from.name, tableParts[0])
      : tableParts.length === 2 &&
        partMatches(relation.from.namespace, tableParts[0]) &&
        partMatches(relation.from.name, tableParts[1]);
    return tableMatches &&
      relation.columns.length === requestedColumns.length &&
      relation.columns.every((column, index) => {
        const requested = requestedColumns[index];
        return requested?.length === 1 && partMatches(column, requested[0]);
      });
  });
  return matches.length === 1 ? matches[0] ?? null : null;
};

export interface ReferenceChoice {
  readonly relation: Relation;
  readonly values: readonly { readonly column: string; readonly value: CellValue }[];
}

/** Consumer-supplied completion commands keep the picker independent from the
 * form, AI and cell-edit workflows that reuse it. */
export interface ReferencePickerRequest {
  /** Optional context shown above the rows, such as an AI clarification. */
  readonly prompt?: string;
  readonly onChoose: (choice: ReferenceChoice) => void | Promise<void>;
  /** Optional explicit NULL/clear action for a nullable cell relation. */
  readonly onClear?: () => void | Promise<void>;
  readonly onCancel?: () => void | Promise<void>;
}

export interface ReferencePickerState {
  readonly request: ReferencePickerRequest;
  readonly relation: Relation;
  readonly phase: 'list' | 'search';
  readonly query: string;
  readonly appliedQuery: string;
  readonly searchColumn: string;
  readonly labelColumns: readonly string[];
  readonly result: ResultSet | null;
  readonly index: number;
  readonly page: Page;
  readonly total: number;
  readonly loading: boolean;
  readonly error: string | null;
}
