/** Shared parent-record selector for Quick Add, Ask AI and cell editing. It
 * browses only through source capabilities and returns declared key values;
 * consumers decide how those values change their own state. */

import type { StoreApi } from 'zustand/vanilla';
import { asIntrospectable, type DataSource } from '../../../domain/datasource/DataSource.ts';
import type { CellValue, ResultSet } from '../../../domain/datasource/ResultSet.ts';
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
  | 'clearReferencePicker'
  | 'chooseReference'
>;

/** The parent columns a picker row shows AFTER its declared key: recognizable
 *  human text for choosing between otherwise opaque IDs. Sensitive-looking
 *  columns are never used as labels. Empty when none resolve — the row then
 *  shows the key alone. */
const labelColumns = (columns: readonly ColumnDef[]): readonly string[] => {
  const safe = columns.filter((column) =>
    !/(password|token|secret|hash|credential)/i.test(column.name),
  );
  const preferred = ['name', 'title', 'label', 'display_name', 'username', 'email', 'code'];
  const resolved = preferred.flatMap((name) => {
    const column = safe.find((candidate) => candidate.name.toLowerCase() === name);
    return column ? [column.name] : [];
  });
  return [...new Set(resolved)].slice(0, 2);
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

/** Index of the row whose declared key equals the bound values, or -1. */
const matchIndexOf = (
  rows: ResultSet,
  relation: Relation,
  preselect: readonly CellValue[] | null,
): number => {
  if (!preselect || preselect.length === 0) return -1;
  return rows.rows.findIndex((row) =>
    relation.refColumns.every((column, index) => {
      const columnIndex = rows.columns.findIndex((candidate) => candidate.name === column);
      return columnIndex >= 0 &&
        String(row[columnIndex] ?? '') === String(preselect[index] ?? '');
    }),
  );
};

/** Offset of the page holding the bound row, deduced from its position in
 *  stable-key order (rows at or before the key ÷ page length). The LIST is
 *  never narrowed — this only decides which page to open. Null when the
 *  position can't be established (composite keys, failed count, row gone). */
const locatePageOffset = async (
  source: DataSource,
  relation: Relation,
  preselect: readonly CellValue[],
  limit: number,
): Promise<number | null> => {
  const column = relation.refColumns[0];
  if (relation.refColumns.length !== 1 || !column) return null;
  const result = await browseTable(source, relation.to, {
    page: firstPage(1),
    filter: {
      conditions: [{ column, op: 'lte', value: String(preselect[0] ?? '') }],
    },
    sort: null,
    stableKey: relation.refColumns,
  });
  if (!result.ok || result.value.rows.rows.length === 0) return null;
  const index = result.value.total - 1;
  return Math.max(0, Math.floor(index / limit) * limit);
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
    openReferencePicker: async (completion, relation, preselect = null) => {
      const active = source();
      if (!active) return;
      const page = firstPage(20);
      const seed: ReferencePickerState = {
        request: completion,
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
      const requestId = ++epoch;
      set({ referencePicker: seed });
      const introspectable = asIntrospectable(active);
      const [schema, result] = await Promise.all([
        introspectable?.describe(relation.to).catch(() => null) ?? null,
        browseTable(active, relation.to, {
          page,
          filter: null, // always the complete list — positioning never narrows it
          sort: null,
          stableKey: relation.refColumns,
        }),
      ]);
      const current = get().referencePicker;
      if (requestId !== epoch || !current) return;
      const labels = schema ? labelColumns(columnsOf(schema)) : relation.refColumns;
      const searchColumn = labels[0] ?? relation.refColumns[0] ?? '';
      if (!result.ok) {
        set({
          referencePicker: {
            ...current,
            labelColumns: labels,
            searchColumn,
            loading: false,
            error: result.error.message,
          },
        });
        return;
      }
      const rows = result.value.rows;
      const selected = matchIndexOf(rows, relation, preselect);
      const opened: ReferencePickerState = {
        ...current,
        labelColumns: labels,
        searchColumn,
        result: rows,
        total: result.value.total,
        index: Math.max(0, selected),
        loading: false,
        error: rows.rows.length === 0 ? 'no parent rows available' : null,
      };
      set({ referencePicker: opened });
      // The list always stays whole. When the bound row isn't within the
      // first window, jump to its page (deduced from key order) and land the
      // highlight on it — never into a filtered one-row list.
      if (preselect && preselect.length > 0 && selected < 0) {
        const offset = await locatePageOffset(active, relation, preselect, page.limit);
        if (requestId !== epoch || offset === null || offset === page.offset) return;
        await loadPage(opened, { offset, limit: page.limit });
        const after = get().referencePicker;
        const adjusted = after?.result
          ? matchIndexOf(after.result, relation, preselect)
          : -1;
        if (after && adjusted >= 0) {
          set({ referencePicker: { ...after, index: adjusted } });
        }
      }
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
      set({ referencePicker: null });
      void picker.request.onCancel?.();
    },

    clearReferencePicker: async () => {
      const picker = get().referencePicker;
      const clear = picker?.request.onClear;
      if (!picker || !clear) return;
      epoch += 1;
      set({ referencePicker: null });
      await clear();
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
      const choice: ReferenceChoice = {
        relation: picker.relation,
        values,
      };
      set({ referencePicker: null });
      await picker.request.onChoose(choice);
    },
  };
};
