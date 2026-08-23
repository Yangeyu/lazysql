/** Searchable single-value picker shared by row insertion and cell editing. */

import React from 'react';
import { TextAttributes } from '@opentui/core';
import { Overlay } from './Overlay.tsx';
import { truncateByWidth } from './wrapText.ts';
import { INPUT_CURSOR, theme } from '../theme/theme.ts';

export interface ChoicePickerOption {
  readonly key: string;
  readonly label: string;
}

interface Props {
  readonly title: string;
  readonly choices: readonly ChoicePickerOption[];
  readonly total: number;
  readonly index: number;
  readonly query: string;
  readonly hints: string;
  readonly termRows: number;
  readonly termCols: number;
  readonly onQuery: (query: string) => void;
  readonly onSelect: (index: number) => void;
  readonly onChoose: () => void;
}

const ChoicePickerImpl = ({
  title,
  choices,
  total,
  index,
  query,
  hints,
  termRows,
  termCols,
  onQuery,
  onSelect,
  onChoose,
}: Props) => {
  const width = Math.max(1, Math.min(termCols - 2, 72));
  const innerWidth = Math.max(1, width - 4);
  const height = Math.max(7, Math.min(termRows, Math.max(1, choices.length) + 6));
  const bodyRows = Math.max(0, height - 6);
  const maxTop = Math.max(0, choices.length - bodyRows);
  const top = Math.max(0, Math.min(maxTop, index - bodyRows + 1));
  const visible = choices.slice(top, top + bodyRows);

  return (
    <Overlay termRows={termRows} termCols={termCols} width={width} height={height}>
      <text wrapMode="none">
        <span bg={theme.accent} fg={theme.onAccent} attributes={TextAttributes.BOLD}>
          {' choose '}
        </span>
        <b>{` ${truncateByWidth(title, Math.max(1, innerWidth - 10))}`}</b>
      </text>
      <box flexDirection="row">
        <input
          value={query}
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
        visible.map((choice, visibleIndex) => {
          const choiceIndex = top + visibleIndex;
          const focused = choiceIndex === index;
          return (
            <box
              key={choice.key}
              flexDirection="row"
              onMouseDown={() => onSelect(choiceIndex)}
            >
              <text wrapMode="none" width={2} fg={focused ? theme.accent : theme.muted}>
                {focused ? '› ' : '  '}
              </text>
              <text
                wrapMode="none"
                width={Math.max(1, innerWidth - 2)}
                fg={focused ? theme.cyan : theme.focusFg}
              >
                {truncateByWidth(choice.label, Math.max(1, innerWidth - 2))}
              </text>
            </box>
          );
        })
      )}
      <text wrapMode="none" fg={theme.muted}>
        {truncateByWidth(
          `${Math.min(choices.length, index + 1)}/${choices.length} of ${total} values`,
          innerWidth,
        )}
      </text>
      <text wrapMode="none" fg={theme.border} onMouseDown={onChoose}>
        {truncateByWidth(hints, innerWidth)}
      </text>
    </Overlay>
  );
};

export const ChoicePicker = React.memo(ChoicePickerImpl);
