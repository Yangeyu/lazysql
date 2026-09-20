import type { StoreApi } from 'zustand/vanilla';
import type { DataSource } from '../../../domain/datasource/DataSource.ts';
import type { ValueContent } from '../../../domain/datasource/value.ts';
import { readValues } from '../../../application/usecases/ReadValues.ts';
import type { AppState, Inspector, ValueLoadInspect } from '../store.ts';

interface InspectSliceCtx {
  readonly set: StoreApi<AppState>['setState'];
  readonly get: StoreApi<AppState>['getState'];
  readonly source: () => DataSource | null;
}

type InspectActions = Pick<AppState,
  | 'openValue' | 'openRecord' | 'closeInspector'
  | 'scrollInspector' | 'setInspectorViewport'
>;

/** Cell and record inspection differ only in the selected columns and layout.
 * Source references are resolved before either view receives its content. */
export const createInspectSlice = ({ set, get, source }: InspectSliceCtx): InspectActions => {
  let pendingRead: AbortController | null = null;

  const openInspection = async (kind: 'cell' | 'record'): Promise<void> => {
    const { result, gridRow, gridCol, page, surface } = get();
    const row = result?.rows[gridRow];
    if (!result || !row || (kind === 'cell' && !result.columns[gridCol])) return;
    const indices = kind === 'cell' ? [gridCol] : result.columns.map((_, index) => index);
    const values = indices.map((index) => row[index] ?? null);
    const references = indices.map((index) => result.valueRefs?.[gridRow]?.[index] ?? null);
    const rowNumber = (surface === 'browse' ? page.offset : 0) + gridRow + 1;
    pendingRead?.abort();
    pendingRead = null;
    let content: readonly ValueContent[];

    if (references.some(Boolean)) {
      const abort = new AbortController();
      pendingRead = abort;
      const active = source();
      const pending: ValueLoadInspect = {
        kind: 'valueLoad', state: 'loading', offset: 0,
        title: kind === 'cell' ? references[0]?.title ?? result.columns[gridCol]?.name ?? '' : `Record ${rowNumber}`,
      };
      set({ inspector: pending, inspectorMaxScroll: null });
      if (!active) {
        pendingRead = null;
        set({ inspector: { ...pending, state: 'error', message: 'connection is not available' } });
        return;
      }
      const resolved = await readValues(active, values, references, abort.signal);
      // Viewport updates replace inspector objects; the request owns completion,
      // not an object identity. Navigation and connection changes revoke it.
      if (pendingRead !== abort || abort.signal.aborted || get().inspector?.kind !== 'valueLoad' || source() !== active) return;
      pendingRead = null;
      if (!resolved.ok) {
        set({ inspector: { ...pending, state: 'error', message: resolved.error.message } });
        return;
      }
      content = resolved.value;
    } else {
      content = values.map((value) => ({ value, truncated: false }));
    }

    let inspector: Inspector;
    if (kind === 'cell') {
      const column = result.columns[gridCol];
      const value = content[0];
      if (!column || !value) return;
      inspector = {
        kind: 'cell', mode: 'view', column: references[0]?.title ?? column.name,
        value: value.value, temporalKind: column.temporalKind, offset: 0,
        ...(references[0] ? { readOnly: true } : {}),
        ...(value.truncated ? { truncated: true, notice: value.notice } : {}),
      };
    } else {
      const incomplete = content.flatMap((value, index) => value.truncated
        ? [`${result.columns[index]?.name}: ${value.notice ?? 'content is incomplete'}`] : []);
      inspector = {
        kind: 'record', columns: result.columns, row: content.map((value) => value.value),
        rowNumber, offset: 0,
        ...(incomplete.length ? { truncated: true, notice: incomplete.join('; ') } : {}),
      };
    }
    set({ inspector, inspectorMaxScroll: null });
  };

  return {
    openValue: () => openInspection('cell'),
    openRecord: () => openInspection('record'),
    closeInspector: () => {
      pendingRead?.abort();
      pendingRead = null;
      set({ inspector: null, inspectorMaxScroll: null });
    },
    scrollInspector: (delta) => set((state) => {
      if (!state.inspector) return {};
      const offset = Math.max(0, Math.min(
        state.inspectorMaxScroll ?? Number.MAX_SAFE_INTEGER,
        state.inspector.offset + delta,
      ));
      return { inspector: { ...state.inspector, offset } };
    }),
    setInspectorViewport: (maxScroll) => set((state) => {
      if (!state.inspector) return state.inspectorMaxScroll === null ? {} : { inspectorMaxScroll: null };
      const max = Math.max(0, maxScroll);
      const offset = Math.min(state.inspector.offset, max);
      if (state.inspectorMaxScroll === max && state.inspector.offset === offset) return {};
      return { inspectorMaxScroll: max, inspector: { ...state.inspector, offset } };
    }),
  };
};
