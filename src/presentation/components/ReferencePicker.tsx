import React from 'react';
import { TextAttributes } from '@opentui/core';
import stringWidth from 'string-width';
import type { ReferencePickerState } from '../app/referencePicker.ts';
import { Overlay } from './Overlay.tsx';
import { truncateByWidth } from './wrapText.ts';
import { INPUT_CURSOR, theme } from '../theme/theme.ts';

interface Props {
  readonly picker: ReferencePickerState;
  readonly hints: string;
  readonly termRows: number;
  readonly termCols: number;
  readonly onQuery: (query: string) => void;
  readonly onSearch: () => void;
  readonly onSelect: (index: number) => void;
  readonly onChoose: () => void;
}

const ReferencePickerImpl = ({
  picker,
  hints,
  termRows,
  termCols,
  onQuery,
  onSearch,
  onSelect,
  onChoose,
}: Props) => {
  const width = Math.max(1, Math.min(termCols - 2, 96));
  const innerWidth = Math.max(1, width - 4);
  const height = Math.max(8, Math.min(termRows, 20));
  const question = picker.owner.kind === 'assistant' ? picker.owner.question : null;
  const bodyRows = Math.max(1, height - (question ? 8 : 7));
  const rows = picker.result?.rows ?? [];
  const maxTop = Math.max(0, rows.length - bodyRows);
  const top = Math.max(0, Math.min(maxTop, picker.index - bodyRows + 1));
  const visible = rows.slice(top, top + bodyRows);
  const from = picker.total === 0 ? 0 : picker.page.offset + 1;
  const to = picker.page.offset + rows.length;
  const cell = (row: (typeof rows)[number], name: string): string => {
    const index = picker.result?.columns.findIndex((column) => column.name === name) ?? -1;
    const value = index >= 0 ? row[index] : null;
    return value === null || value === undefined ? 'NULL' : String(value);
  };

  return (
    <Overlay termRows={termRows} termCols={termCols} width={width} height={height}>
      <text wrapMode="none">
        <span bg={theme.accent} fg={theme.onAccent} attributes={TextAttributes.BOLD}>
          {' choose '}
        </span>
        <b>{` ${truncateByWidth(picker.relation.to.name, Math.max(1, innerWidth - 10))}`}</b>
      </text>
      {question ? (
        <text wrapMode="none" fg={theme.yellow}>
          {truncateByWidth(question, innerWidth)}
        </text>
      ) : null}
      <box flexDirection="row">
        <text wrapMode="none" width={Math.min(12, innerWidth)} fg={theme.muted}>
          {truncateByWidth(`${picker.searchColumn}:`, Math.min(12, innerWidth))}
        </text>
        {picker.phase === 'search' ? (
          <input
            value={picker.query}
            placeholder="type to search"
            focused
            width={Math.max(1, innerWidth - 12)}
            textColor={theme.cyan}
            cursorStyle={INPUT_CURSOR}
            cursorColor={theme.accent}
            onInput={onQuery}
            onSubmit={onSearch}
          />
        ) : (
          <text wrapMode="none" width={Math.max(1, innerWidth - 12)} fg={theme.cyan}>
            {truncateByWidth(picker.appliedQuery || '<all rows>  ·  / to search', Math.max(1, innerWidth - 12))}
          </text>
        )}
      </box>
      {visible.map((row, visibleIndex) => {
        const index = top + visibleIndex;
        const focused = picker.phase === 'list' && index === picker.index;
        // The row leads with its declared key (what ⏎ actually binds); the
        // human-readable label follows and gives way first when space runs out.
        const key = picker.relation.refColumns.map((name) => cell(row, name)).join(', ');
        const label = picker.labelColumns.map((name) => cell(row, name)).join(' · ');
        const labelIsKey =
          picker.labelColumns.length === picker.relation.refColumns.length &&
          picker.labelColumns.every(
            (name, columnIndex) => name === picker.relation.refColumns[columnIndex],
          );
        const cellWidth = Math.max(1, innerWidth - 2);
        const line = picker.labelColumns.length === 0 || labelIsKey
          ? truncateByWidth(key, cellWidth)
          : `${key} · ${truncateByWidth(label, Math.max(1, cellWidth - stringWidth(key) - 3))}`;
        return (
          <box key={`${index}:${key}`} flexDirection="row" onMouseDown={() => onSelect(index)}>
            <text wrapMode="none" width={2} fg={focused ? theme.accent : theme.muted}>
              {focused ? '› ' : '  '}
            </text>
            <text wrapMode="none" width={cellWidth} fg={focused ? theme.cyan : theme.focusFg}>
              {line}
            </text>
          </box>
        );
      })}
      {visible.length === 0 ? (
        <text wrapMode="none" fg={picker.loading ? theme.yellow : theme.muted}>
          {truncateByWidth(picker.loading ? 'loading parent rows…' : 'no parent rows', innerWidth)}
        </text>
      ) : null}
      <text wrapMode="none" fg={picker.error ? theme.red : theme.muted}>
        {truncateByWidth(
          picker.error ? `⚠ ${picker.error}` : `${from}-${to}/${picker.total} · binds ${picker.relation.columns.join(', ')}`,
          innerWidth,
        )}
      </text>
      <text wrapMode="none" fg={theme.border} onMouseDown={onChoose}>
        {truncateByWidth(hints, innerWidth)}
      </text>
    </Overlay>
  );
};

export const ReferencePicker = React.memo(ReferencePickerImpl);
