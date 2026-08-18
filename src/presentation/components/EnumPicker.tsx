/** Enum-value picker for Quick Add: a column whose value set is closed renders
 *  this instead of accepting free text. Type-to-filter narrows the declared
 *  values (fzf-style); the highlight and the rendered list share the slice's
 *  `filteredEnumChoices` so they can never disagree. */

import React from 'react';
import { TextAttributes } from '@opentui/core';
import {
  filteredEnumChoices,
  type EnumPickerState,
  type RowInsertDraft,
} from '../app/slices/rowInsert.ts';
import { Overlay } from './Overlay.tsx';
import { truncateByWidth } from './wrapText.ts';
import { INPUT_CURSOR, theme } from '../theme/theme.ts';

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
  const width = Math.max(1, Math.min(termCols - 2, 72));
  const innerWidth = Math.max(1, width - 4);
  // Fixed rows: title + filter input + count line + hints + 2 border rows;
  // the body area holds the list, and the empty state occupies its first row.
  const height = Math.max(7, Math.min(termRows, Math.max(1, choices.length) + 6));
  const bodyRows = Math.max(0, height - 6);
  const maxTop = Math.max(0, choices.length - bodyRows);
  const top = Math.max(0, Math.min(maxTop, picker.index - bodyRows + 1));
  const visible = choices.slice(top, top + bodyRows);

  return (
    <Overlay termRows={termRows} termCols={termCols} width={width} height={height}>
      <text wrapMode="none">
        <span bg={theme.accent} fg={theme.onAccent} attributes={TextAttributes.BOLD}>
          {' choose '}
        </span>
        <b>{` ${truncateByWidth(field.column.name, Math.max(1, innerWidth - 10))}`}</b>
      </text>
      <box flexDirection="row">
        <input
          value={picker.query}
          placeholder="type to filter"
          focused
          width={innerWidth}
          textColor={theme.cyan}
          cursorStyle={INPUT_CURSOR}
          cursorColor={theme.accent}
          onInput={onQuery}
          onSubmit={onChoose}
        />
      </box>
      {visible.length === 0 ? (
        <text wrapMode="none" fg={theme.muted}>
          {truncateByWidth('no matching values', innerWidth)}
        </text>
      ) : (
        visible.map((value, visibleIndex) => {
          const index = top + visibleIndex;
          const focused = index === picker.index;
          return (
            <box key={`${index}:${value}`} flexDirection="row" onMouseDown={() => onSelect(index)}>
              <text wrapMode="none" width={2} fg={focused ? theme.accent : theme.muted}>
                {focused ? '› ' : '  '}
              </text>
              <text
                wrapMode="none"
                width={Math.max(1, innerWidth - 2)}
                fg={focused ? theme.cyan : theme.focusFg}
              >
                {truncateByWidth(value === '' ? "''" : value, Math.max(1, innerWidth - 2))}
              </text>
            </box>
          );
        })
      )}
      <text wrapMode="none" fg={theme.muted}>
        {truncateByWidth(
          `${Math.min(choices.length, picker.index + 1)}/${choices.length} of ${
            declared.length
          } values`,
          innerWidth,
        )}
      </text>
      <text wrapMode="none" fg={theme.border} onMouseDown={onChoose}>
        {truncateByWidth(hints, innerWidth)}
      </text>
    </Overlay>
  );
};

export const EnumPicker = React.memo(EnumPickerImpl);