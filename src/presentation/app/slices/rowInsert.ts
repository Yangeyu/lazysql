/** Quick Add state and actions. The draft distinguishes omitted fields,
 * explicit NULL, and concrete text so database omission semantics and empty
 * strings never collapse into the same UI value. Declared enum columns close
 * their value set: `activateInsertField` opens a picker over the column's
 * `enumValues` instead of accepting free text, so an invalid value has no
 * production path (MySQL's non-strict mode silently writes '' otherwise). */

import type { StoreApi } from 'zustand/vanilla';
import {
  asEditPreviewable,
  asRowEditable,
  type DataSource,
} from '../../../domain/datasource/DataSource.ts';
import type { CellValue } from '../../../domain/datasource/ResultSet.ts';
import type { RowPatch } from '../../../domain/datasource/edit.ts';
import { insertValueSources, type InsertValueSource } from '../../../domain/datasource/insert.ts';
import {
  columnsOf,
  insertBehaviorOf,
  objectRefKey,
  type ColumnDef,
  type ObjectRef,
  type Relation,
} from '../../../domain/datasource/schema.ts';
import { insertRow } from '../../../application/usecases/InsertRow.ts';
import { relationIdentity, type ReferenceChoice } from '../referencePicker.ts';
import { appError, fromError } from '../appError.ts';
import type { AppState } from '../store.ts';
import type { IdGenerator } from '../../../application/ports/IdGenerator.ts';
import { clampChoiceIndex, filterChoiceValues } from '../../choice.ts';

export type InsertFieldInput =
  | { readonly kind: 'omit' }
  | { readonly kind: 'null' }
  | { readonly kind: 'value'; readonly text: string }
  | { readonly kind: 'bound'; readonly value: CellValue };

export interface InsertFieldDraft {
  readonly column: ColumnDef;
  readonly source: InsertValueSource;
  readonly input: InsertFieldInput;
}

export interface RowInsertDraft {
  readonly ref: ObjectRef;
  readonly fields: readonly InsertFieldDraft[];
  readonly index: number;
  readonly error: string | null;
  /** Open enum-value picker over one field, or null while the form is active.
   *  Nested in the draft so `cancelInsert` and connection resets discard it
   *  with the form; optional keeps older draft literals (tests) valid. */
  readonly picker?: EnumPickerState | null;
}

/** Transient enum-value selector for one declared-enum field of the draft. */
export interface EnumPickerState {
  readonly fieldIndex: number;
  /** Live filter over the column's declared values; empty shows them all. */
  readonly query: string;
  /** Highlighted row within the FILTERED values. */
  readonly index: number;
}

/** Case-insensitive substring match over declared enum values — the single
 *  definition of which rows the picker shows, shared by the slice (clamping and
 *  apply) and the component (rendering) so the index can never disagree. */
export const filteredEnumChoices = (
  values: readonly string[],
  query: string,
): readonly string[] => filterChoiceValues(values, query, String);

type PatchResult =
  | { readonly ok: true; readonly value: RowPatch }
  | { readonly ok: false; readonly error: string; readonly index: number };

/** Convert the explicit form states into the values the row-write port binds. */
export const insertPatch = (draft: RowInsertDraft): PatchResult => {
  const patch: Array<{ readonly column: string; readonly value: unknown }> = [];
  for (let index = 0; index < draft.fields.length; index += 1) {
    const field = draft.fields[index];
    if (!field) continue;
    const { column, input } = field;
    const behavior = insertBehaviorOf(column);
    if (input.kind === 'omit') {
      if (behavior.kind === 'required') {
        return { ok: false, error: `${column.name} is required`, index };
      }
      continue;
    }
    if (field.source.kind === 'database') {
      return { ok: false, error: `${column.name} is managed by the database`, index };
    }
    if (input.kind === 'null') {
      if (!column.nullable) {
        return { ok: false, error: `${column.name} does not accept NULL`, index };
      }
      patch.push({ column: column.name, value: null });
      continue;
    }

    if (input.kind === 'bound') {
      patch.push({ column: column.name, value: input.value });
      continue;
    }

    if (column.enumValues && !column.enumValues.includes(input.text)) {
      return {
        ok: false,
        error: `${column.name} must be one of: ${column.enumValues.join(', ')}`,
        index,
      };
    }
    if (column.jsonKind) {
      try {
        JSON.parse(input.text);
      } catch {
        return { ok: false, error: `${column.name} is not valid JSON`, index };
      }
    }
    if (column.valueKind === 'boolean') {
      const word = input.text.trim().toLowerCase();
      if (word !== 'true' && word !== 'false') {
        return { ok: false, error: `${column.name} must be true or false`, index };
      }
      patch.push({ column: column.name, value: word === 'true' });
      continue;
    }
    patch.push({ column: column.name, value: input.text });
  }
  return { ok: true, value: patch };
};

/** The currently bound key values of a reference relation, in refColumns order
 *  — one sibling field per child column contributes its bound value. Null when
 *  any part is unbound, so a reopen then starts on page one. */
const referencePreselect = (
  draft: RowInsertDraft,
  relation: Relation,
): readonly CellValue[] | null => {
  const key = relationIdentity(relation);
  const values: CellValue[] = [];
  for (let index = 0; index < relation.refColumns.length; index += 1) {
    const childColumn = relation.columns[index];
    if (!childColumn) return null;
    const sibling = draft.fields.find(
      (candidate) =>
        candidate.source.kind === 'reference' &&
        relationIdentity(candidate.source.relation) === key &&
        candidate.column.name === childColumn,
    );
    const input = sibling?.input;
    if (!input || input.kind !== 'bound') return null;
    values.push(input.value);
  }
  return values;
};

export interface RowInsertSliceCtx {
  readonly set: StoreApi<AppState>['setState'];
  readonly get: StoreApi<AppState>['getState'];
  readonly source: () => DataSource | null;
  readonly idGenerator: IdGenerator | null;
}

export type RowInsertActions = Pick<
  AppState,
  | 'beginInsert'
  | 'cancelInsert'
  | 'moveInsertField'
  | 'selectInsertField'
  | 'setInsertFieldValue'
  | 'setInsertFieldKind'
  | 'cycleInsertChoice'
  | 'activateInsertField'
  | 'applyInsertReference'
  | 'moveEnumPicker'
  | 'selectEnumPicker'
  | 'setEnumPickerQuery'
  | 'applyEnumPick'
  | 'cancelEnumPicker'
  | 'submitInsert'
>;

export const createRowInsertSlice = ({
  set,
  get,
  source,
  idGenerator,
}: RowInsertSliceCtx): RowInsertActions => {
  const isNavigable = (field: InsertFieldDraft): boolean =>
    field.source.kind === 'user' || field.source.kind === 'reference';

  const isTextEditable = (field: InsertFieldDraft): boolean =>
    field.source.kind === 'user';

  /** Declared enum columns of user-owned fields choose from their value set
   *  instead of accepting text (references/database fields never reach it). */
  const isEnumField = (field: InsertFieldDraft): boolean =>
    field.source.kind === 'user' && (field.column.enumValues?.length ?? 0) > 0;

  const preferredIndex = (fields: readonly InsertFieldDraft[]): number => {
    const required = fields.findIndex(
      (field) => isNavigable(field) && insertBehaviorOf(field.column).kind === 'required',
    );
    if (required >= 0) return required;
    const editable = fields.findIndex(isNavigable);
    return editable >= 0 ? editable : 0;
  };

  const updateField = (index: number, input: InsertFieldInput): void => {
    const draft = get().rowInsert;
    const field = draft?.fields[index];
    if (!draft || !field || !isNavigable(field)) return;
    set({
      rowInsert: {
        ...draft,
        fields: draft.fields.map((field, fieldIndex) =>
          fieldIndex === index ? { ...field, input } : field,
        ),
        error: null,
      },
    });
  };

  /** Clamp a highlight request against the FILTERED values — move and mouse
   *  selection share the one rule for what index is legal. */
  const pickerIndex = (draft: RowInsertDraft, index: number): RowInsertDraft | null => {
    const { picker } = draft;
    const field = picker ? draft.fields[picker.fieldIndex] : null;
    if (!picker || !field) return null;
    const count = filteredEnumChoices(field.column.enumValues ?? [], picker.query).length;
    const clamped = clampChoiceIndex(count, index);
    if (clamped === null) return null;
    return {
      ...draft,
      picker: {
        ...picker,
        index: clamped,
      },
    };
  };

  return {
    beginInsert: () => {
      const live = source();
      const { current, structure, structureRelations, surface, insertable } = get();
      if (
        !live || !insertable || surface !== 'browse' || current?.kind !== 'table'
      ) return;
      if (!structure || objectRefKey(structure.ref) !== objectRefKey(current)) {
        set({ error: appError('column schema is not available — cannot insert') });
        return;
      }
      const columns = columnsOf(structure);
      const sources = insertValueSources(columns, structureRelations);
      const fields: InsertFieldDraft[] = [];
      for (let index = 0; index < columns.length; index += 1) {
        const column = columns[index];
        const valueSource = sources[index];
        if (!column || !valueSource) continue;
        if (valueSource.kind !== 'program') {
          fields.push({ column, source: valueSource, input: { kind: 'omit' } });
          continue;
        }
        if (!valueSource.constraint) {
          set({
            error: appError(
              `cannot generate ${column.name}: ${column.dataType} declares no supported ID format`,
            ),
          });
          return;
        }
        if (!idGenerator) {
          set({ error: appError('program ID generator is unavailable') });
          return;
        }
        const generated = idGenerator.generate(valueSource.constraint);
        if (!generated.ok) {
          set({ error: appError(`${column.name}: ${generated.error.message}`) });
          return;
        }
        fields.push({
          column,
          source: valueSource,
          input: { kind: 'bound', value: generated.value },
        });
      }
      set({
        mode: 'rowInsert',
        rowInsert: {
          ref: current,
          fields,
          index: preferredIndex(fields),
          error: null,
          picker: null,
        },
        error: null,
        notice: null,
      });
    },

    cancelInsert: () => set({ mode: 'normal', rowInsert: null, referencePicker: null }),

    moveInsertField: (delta) =>
      set((state) => {
        const draft = state.rowInsert;
        if (!draft || draft.fields.length === 0) return {};
        const editable = draft.fields
          .map((field, index) => ({ field, index }))
          .filter(({ field }) => isNavigable(field))
          .map(({ index }) => index);
        if (editable.length === 0) return {};
        const current = editable.indexOf(draft.index);
        const position = Math.max(
          0,
          Math.min(editable.length - 1, (current >= 0 ? current : 0) + delta),
        );
        const index = editable[position] ?? draft.index;
        return { rowInsert: { ...draft, index, error: null } };
      }),

    selectInsertField: (index) =>
      set((state) => {
        const draft = state.rowInsert;
        const field = draft?.fields[index];
        if (!draft || !field || !isNavigable(field)) return {};
        return {
          rowInsert: {
            ...draft,
            index,
            error: null,
          },
        };
      }),

    setInsertFieldValue: (index, value) => {
      const field = get().rowInsert?.fields[index];
      if (field && isTextEditable(field)) updateField(index, { kind: 'value', text: value });
    },

    setInsertFieldKind: (kind) => {
      const draft = get().rowInsert;
      const field = draft?.fields[draft.index];
      if (!draft || !field) return;
      if (field.source.kind === 'user') {
        updateField(draft.index, kind === 'value' ? { kind: 'value', text: '' } : { kind });
      } else if (field.source.kind === 'reference' && kind !== 'value') {
        updateField(draft.index, { kind });
      }
    },

    cycleInsertChoice: () => {
      const draft = get().rowInsert;
      const field = draft?.fields[draft.index];
      if (!draft || !field || !isTextEditable(field)) return;
      const choices = field.column.enumValues?.length
        ? field.column.enumValues
        : field.column.valueKind === 'boolean'
          ? ['false', 'true']
          : [];
      if (choices.length === 0) return;
      const current = field.input.kind === 'value'
        ? choices.indexOf(field.input.text)
        : -1;
      updateField(draft.index, {
        kind: 'value',
        text: choices[(current + 1) % choices.length] ?? choices[0] ?? '',
      });
    },

    activateInsertField: async () => {
      const draft = get().rowInsert;
      if (!draft) return;
      const field = draft?.fields[draft.index];
      if (field?.source.kind === 'reference') {
        // Reopening an already-bound field lands the list on that exact row.
        await get().openReferencePicker(
          {
            onChoose: (choice) => get().applyInsertReference(draft.index, choice),
          },
          field.source.relation,
          referencePreselect(draft, field.source.relation),
        );
      } else if (field && isEnumField(field)) {
        // Preselect the field's current value so re-opening lands where it was.
        const current = field.input.kind === 'value'
          ? field.column.enumValues?.indexOf(field.input.text) ?? -1
          : -1;
        set({
          rowInsert: {
            ...draft,
            picker: {
              fieldIndex: draft.index,
              query: '',
              index: Math.max(0, current),
            },
          },
        });
      } else get().submitInsert();
    },

    moveEnumPicker: (delta) =>
      set((state) => {
        const draft = state.rowInsert;
        const picker = draft?.picker;
        if (!draft || !picker) return {};
        const next = pickerIndex(draft, picker.index + delta);
        return next ? { rowInsert: next } : {};
      }),

    selectEnumPicker: (index) =>
      set((state) => {
        const draft = state.rowInsert;
        if (!draft?.picker) return {};
        const next = pickerIndex(draft, index);
        return next ? { rowInsert: next } : {};
      }),

    setEnumPickerQuery: (query) =>
      set((state) => {
        const draft = state.rowInsert;
        if (!draft?.picker) return {};
        return {
          rowInsert: { ...draft, picker: { ...draft.picker, query, index: 0 } },
        };
      }),

    applyEnumPick: () => {
      const draft = get().rowInsert;
      const picker = draft?.picker;
      const field = picker && draft ? draft.fields[picker.fieldIndex] : null;
      if (!draft || !picker || !field) return;
      const value = filteredEnumChoices(
        field.column.enumValues ?? [],
        picker.query,
      )[picker.index];
      if (value === undefined) return;
      set({
        rowInsert: {
          ...draft,
          picker: null,
          error: null,
          fields: draft.fields.map((entry, index) =>
            index === picker.fieldIndex
              ? { ...entry, input: { kind: 'value' as const, text: value } }
              : entry,
          ),
        },
      });
    },

    cancelEnumPicker: () =>
      set((state) => {
        const draft = state.rowInsert;
        if (!draft?.picker) return {};
        return { rowInsert: { ...draft, picker: null } };
      }),

    applyInsertReference: (fieldIndex, choice: ReferenceChoice) => {
      const draft = get().rowInsert;
      const field = draft?.fields[fieldIndex];
      if (!draft || field?.source.kind !== 'reference') return;
      const selected = new Map(choice.values.map((value) => [value.column, value.value]));
      const key = relationIdentity(choice.relation);
      set({
        rowInsert: {
          ...draft,
          fields: draft.fields.map((field) => {
            if (
              field.source.kind !== 'reference' ||
              relationIdentity(field.source.relation) !== key
            ) {
              return field;
            }
            const value = selected.get(field.column.name);
            return value === undefined
              ? field
              : { ...field, input: { kind: 'bound', value } };
          }),
          error: null,
        },
      });
    },

    submitInsert: () => {
      const draft = get().rowInsert;
      const live = source();
      if (!draft || !live) return;
      const parsed = insertPatch(draft);
      if (!parsed.ok) {
        set({ rowInsert: { ...draft, index: parsed.index, error: parsed.error } });
        return;
      }
      const preview = asEditPreviewable(live);
      if (!asRowEditable(live) || !preview) {
        set({ rowInsert: { ...draft, error: 'this source cannot preview and insert rows' } });
        return;
      }
      const patch = parsed.value;
      set({
        mode: 'confirm',
        pending: {
          title: `Insert one row into ${draft.ref.name}?`,
          statement: preview.previewInsert(draft.ref, patch),
          tone: 'normal',
          cancel: () => set({ mode: 'rowInsert' }),
          run: async () => {
            const active = source();
            if (!active) return;
            const result = await insertRow(active, draft.ref, patch);
            if (!result.ok) {
              set({
                mode: 'rowInsert',
                rowInsert: { ...draft, error: result.error.message },
                error: fromError(result.error),
              });
              return;
            }
            set({ rowInsert: null });
            await get().refreshBrowse();
            set({ notice: 'inserted 1 row' });
          },
        },
      });
    },
  };
};
