/** Closed-value cell editor for declared enums and booleans. */

import React from 'react';
import type { CellEditor } from '../app/store.ts';
import { filterChoiceValues } from '../choice.ts';
import { ChoicePicker } from './ChoicePicker.tsx';

interface Props {
  readonly column: string;
  readonly editor: Extract<CellEditor, { readonly kind: 'choice' }>;
  readonly hints: string;
  readonly termRows: number;
  readonly termCols: number;
  readonly onQuery: (query: string) => void;
  readonly onSelect: (index: number) => void;
  readonly onChoose: () => void;
}

const CellChoiceEditorImpl = ({
  column,
  editor,
  hints,
  termRows,
  termCols,
  onQuery,
  onSelect,
  onChoose,
}: Props) => {
  const indexed = editor.choices.map((choice, index) => ({ choice, index }));
  const filtered = filterChoiceValues(indexed, editor.query, ({ choice }) => choice.label);

  return (
    <ChoicePicker
      title={`${column} · ${editor.source}`}
      choices={filtered.map(({ choice, index }) => ({
        key: `${index}:${choice.label}`,
        label: choice.label,
      }))}
      total={editor.choices.length}
      index={editor.index}
      query={editor.query}
      hints={hints}
      termRows={termRows}
      termCols={termCols}
      onQuery={onQuery}
      onSelect={onSelect}
      onChoose={onChoose}
    />
  );
};

export const CellChoiceEditor = React.memo(CellChoiceEditorImpl);
