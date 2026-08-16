/** Pure insert-field ownership rules. Quick Add uses source-declared defaults,
 * identifier constraints, and declared foreign keys; it never guesses a format
 * from existing values or lets a program-owned ID fall back to raw input. */

import {
  insertBehaviorOf,
  type ColumnDef,
  type IdGenerationConstraint,
  type Relation,
} from './schema.ts';

export type InsertValueSource =
  | { readonly kind: 'database' }
  | {
      readonly kind: 'program';
      readonly constraint: IdGenerationConstraint | null;
    }
  | { readonly kind: 'reference'; readonly relation: Relation }
  | { readonly kind: 'user' };

const insertValueSource = (
  column: ColumnDef,
  relations: readonly Relation[],
  primaryKeyColumns: number,
): InsertValueSource => {
  const behavior = insertBehaviorOf(column);
  if (behavior.kind === 'default' || behavior.kind === 'generated') {
    return { kind: 'database' };
  }
  const relation = relations.find((candidate) => candidate.columns.includes(column.name));
  if (relation) return { kind: 'reference', relation };
  if (
    behavior.kind === 'required' &&
    column.isPrimaryKey &&
    primaryKeyColumns === 1
  ) {
    return { kind: 'program', constraint: column.idGeneration ?? null };
  }
  return { kind: 'user' };
};

/** Classify every field together so only a single-column required primary key
 * is treated as an application-owned ID. Composite keys remain user data,
 * while database ownership and declared references retain precedence. */
export const insertValueSources = (
  columns: readonly ColumnDef[],
  relations: readonly Relation[],
): InsertValueSource[] => {
  const primaryKeyColumns = columns.filter((column) => column.isPrimaryKey).length;
  return columns.map((column) =>
    insertValueSource(column, relations, primaryKeyColumns));
};
