/** Shared parent-record selector for Quick Add and Ask AI clarification. It
 * browses only through source capabilities and returns declared key values;
 * consumers decide how those values change their own draft. */

import type { StoreApi } from 'zustand/vanilla';
import { asIntrospectable, type DataSource } from '../../../domain/datasource/DataSource.ts';
import type { CellValue } from '../../../domain/datasource/ResultSet.ts';
import { columnsOf, type ColumnDef, type Relation } from '../../../domain/datasource/schema.ts';
import { firstPage, type Filter, type Page } from '../../../domain/query/Query.ts';
import { browseTable } from '../../../application/usecases/BrowseTable.ts';
import type { AppState } from '../store.ts';
import type { ReferenceChoice, ReferencePickerState } from '../referencePicker.ts';

export interface ReferencePickerSliceCtx {
  readonly set: StoreApi<AppState>['setState'];
  readonly get: StoreApi<AppState>['getState'];
  readonly source: () => DataSource | null;
}

export type ReferencePickerActions = Pick<
  AppState,
  | 'openReferencePicker'
  | 'moveReferencePicker'
  | 'selectReferencePicker'
  | 'pageReferencePicker'
  | 'beginReferenceSearch'
  | 'setReferenceQuery'
  | 'applyReferenceSearch'
  | 'cancelReferencePicker'
  | 'chooseReference'
>;

const labelColumns = (
  columns: readonly ColumnDef[],
  relation: Relation,
): readonly string[] => {
  const safe = columns.filter((column) =>
    !/(password|token|secret|hash|credential)/i.test(column.name),
  );
  const preferred = ['name', 'title', 'label', 'display_name', 'username', 'email', 'code'];
  const resolved = preferred.flatMap((name) => {
    const column = safe.find((candidate) => candidate.name.toLowerCase() === name);
    return column ? [column.name] : [];
  });
  return [...new Set([...resolved, ...relation.refColumns])].slice(0, 2);
};

const pickerFilter = (picker: ReferencePickerState): Filter | null =>
  picker.appliedQuery === ''
    ? null
    : {
        conditions: [{
          column: picker.searchColumn,
          op: 'contains',
          value: picker.appliedQuery,
        }],
      };

export const createReferencePickerSlice = ({
  set,
  get,
  source,
}: ReferencePickerSliceCtx): ReferencePickerActions => {
  let epoch = 0;

  const loadPage = async (picker: ReferencePickerState, page: Page): Promise<void> => {
    const active = source();
    if (!active) return;
    const request = ++epoch;
    set({ referencePicker: { ...picker, page, loading: true, error: null } });
    const result = await browseTable(active, picker.relation.to, {
      page,
      filter: pickerFilter(picker),
      sort: null,
      stableKey: picker.relation.refColumns,
    });
    const current = get().referencePicker;
    if (request !== epoch || !current) return;
    if (!result.ok) {
      set({ referencePicker: { ...current, loading: false, error: result.error.message } });
      return;
    }
    set({
      referencePicker: {
        ...current,
        result: result.value.rows,
        page: result.value.spec.page,
        total: result.value.total,
        index: 0,
        loading: false,
        error: result.value.rows.rows.length === 0 ? 'no matching parent rows' : null,
      },
    });
  };

  return {
    openReferencePicker: async (owner, relation) => {
      const active = source();
      if (!active) return;
      const page = firstPage(20);
      const seed: ReferencePickerState = {
        owner,
        relation,
        phase: 'list',
        query: '',
        appliedQuery: '',
        searchColumn: relation.refColumns[0] ?? '',
        labelColumns: relation.refColumns,
        result: null,
        index: 0,
        page,
        total: 0,
        loading: true,
        error: null,
      };
      const request = ++epoch;
      set({ referencePicker: seed });
      const introspectable = asIntrospectable(active);
      const [schema, result] = await Promise.all([
        introspectable?.describe(relation.to).catch(() => null) ?? null,
        browseTable(active, relation.to, {
          page,
          filter: null,
          sort: null,
          stableKey: relation.refColumns,
        }),
      ]);
      const current = get().referencePicker;
      if (request !== epoch || !current) return;
      const labels = schema ? labelColumns(columnsOf(schema), relation) : relation.refColumns;
      if (!result.ok) {
        set({
          referencePicker: {
            ...current,
            labelColumns: labels,
            searchColumn: labels[0] ?? relation.refColumns[0] ?? '',
            loading: false,
            error: result.error.message,
          },
        });
        return;
      }
      set({
        referencePicker: {
          ...current,
          labelColumns: labels,
          searchColumn: labels[0] ?? relation.refColumns[0] ?? '',
          result: result.value.rows,
          total: result.value.total,
          loading: false,
          error: result.value.rows.rows.length === 0 ? 'no parent rows available' : null,
        },
      });
    },

    moveReferencePicker: (delta) =>
      set((state) => {
        const picker = state.referencePicker;
        const count = picker?.result?.rows.length ?? 0;
        if (!picker || count === 0 || picker.phase !== 'list') return {};
        return {
          referencePicker: {
            ...picker,
            index: Math.max(0, Math.min(count - 1, picker.index + delta)),
          },
        };
      }),

    selectReferencePicker: (index) =>
      set((state) => {
        const picker = state.referencePicker;
        const count = picker?.result?.rows.length ?? 0;
        if (!picker || count === 0 || picker.phase !== 'list') return {};
        return {
          referencePicker: {
            ...picker,
            index: Math.max(0, Math.min(count - 1, index)),
          },
        };
      }),

    pageReferencePicker: (delta) => {
      const picker = get().referencePicker;
      if (!picker || picker.loading) return;
      const offset = Math.max(0, picker.page.offset + delta * picker.page.limit);
      if (offset >= picker.total && delta > 0) return;
      void loadPage(picker, { ...picker.page, offset });
    },

    beginReferenceSearch: () =>
      set((state) => !state.referencePicker ? {} : ({
        referencePicker: { ...state.referencePicker, phase: 'search' },
      })),

    setReferenceQuery: (query) =>
      set((state) => !state.referencePicker ? {} : ({
        referencePicker: { ...state.referencePicker, query },
      })),

    applyReferenceSearch: () => {
      const picker = get().referencePicker;
      if (!picker) return;
      const next = {
        ...picker,
        phase: 'list' as const,
        appliedQuery: picker.query.trim(),
      };
      set({ referencePicker: next });
      void loadPage(next, firstPage(picker.page.limit));
    },

    cancelReferencePicker: () => {
      const picker = get().referencePicker;
      if (!picker) return;
      if (picker.phase === 'search') {
        set({
          referencePicker: {
            ...picker,
            phase: 'list',
            query: picker.appliedQuery,
          },
        });
        return;
      }
      epoch += 1;
      set(picker.owner.kind === 'assistant'
        ? {
            referencePicker: null,
            assistantClarification: null,
            notice: 'AI clarification cancelled',
          }
        : { referencePicker: null });
    },

    chooseReference: async () => {
      const picker = get().referencePicker;
      const row = picker?.result?.rows[picker.index];
      if (!picker || !row) return;
      const values: { column: string; value: CellValue }[] = [];
      for (let index = 0; index < picker.relation.columns.length; index += 1) {
        const child = picker.relation.columns[index];
        const parent = picker.relation.refColumns[index];
        const resultIndex = picker.result?.columns.findIndex((column) => column.name === parent) ?? -1;
        if (!child || resultIndex < 0) {
          set({ referencePicker: { ...picker, error: 'parent key is not present in the result' } });
          return;
        }
        values.push({ column: child, value: row[resultIndex] ?? null });
      }
      const labels = picker.labelColumns.flatMap((name) => {
        const index = picker.result?.columns.findIndex((column) => column.name === name) ?? -1;
        const value = index >= 0 ? row[index] : null;
        return value === null || value === undefined ? [] : [String(value)];
      });
      const choice: ReferenceChoice = {
        relation: picker.relation,
        values,
        label: labels.join(' · ') || picker.relation.to.name,
      };
      set({ referencePicker: null });
      if (picker.owner.kind === 'rowInsert') {
        get().applyInsertReference(picker.owner.fieldIndex, choice);
      } else {
        await get().applyAssistantReference(choice);
      }
    },
  };
};
