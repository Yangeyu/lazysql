/** Enum-value picker for Quick Add: a column whose value set is closed renders
 *  this instead of accepting free text. Type-to-filter narrows the declared
 *  values (fzf-style); the highlight and the rendered list share the slice's
 *  `filteredEnumChoices` so they can never disagree. */

import React from 'react';
import {
  filteredEnumChoices,
  type EnumPickerState,
  type RowInsertDraft,
} from '../app/slices/rowInsert.ts';
import { ChoicePicker } from './ChoicePicker.tsx';

interface Props {
  readonly draft: RowInsertDraft;
  readonly picker: EnumPickerState;
  readonly hints: string;
  readonly termRows: number;
  readonly termCols: number;
  readonly onQuery: (query: string) => void;
  readonly onSelect: (index: number) => void;
  readonly onChoose: () => void;
}

const EnumPickerImpl = ({
  draft,
  picker,
  hints,
  termRows,
  termCols,
  onQuery,
  onSelect,
  onChoose,
}: Props) => {
  const field = draft.fields[picker.fieldIndex];
  if (!field) return null; // a picker always names an existing draft field
  const declared = field.column.enumValues ?? [];
  const choices = filteredEnumChoices(declared, picker.query);

  return (
    <ChoicePicker
      title={field.column.name}
      choices={choices.map((value, index) => ({
        key: `${index}:${value}`,
        label: value === '' ? "''" : value,
      }))}
      total={declared.length}
      index={picker.index}
      query={picker.query}
      hints={hints}
      termRows={termRows}
      termCols={termCols}
      onQuery={onQuery}
      onSelect={onSelect}
      onChoose={onChoose}
    />
  );
};

export const EnumPicker = React.memo(EnumPickerImpl);
