/**
 * RecordView presents one resolved row as an ordered, read-only record.
 * Duplicate column names stay distinct by ordinal, long values wrap, and
 * incomplete source content is visibly marked before it can be mistaken for
 * a complete record. Reads belong to the store, not this view.
 */

import React, { useEffect, useMemo } from 'react';
import { TextAttributes, type MouseEvent } from '@opentui/core';
import type { ColumnMeta, Row } from '../../domain/datasource/ResultSet.ts';
import { theme } from '../theme/theme.ts';
import { formatCellValue } from './cellFormat.ts';
import { Overlay } from './Overlay.tsx';
import { withLocalTimeAnnotation } from './localTime.ts';
import { scrollWindow } from './scrollWindow.ts';
import { truncateByWidth, wrapByWidth } from './wrapText.ts';

interface Props {
  readonly columns: readonly ColumnMeta[];
  readonly row: Row;
  readonly rowNumber: number;
  readonly truncated?: boolean;
  readonly notice?: string;
  readonly offset: number;
  readonly hints: string;
  readonly termRows: number;
  readonly termCols: number;
  readonly onScroll: (delta: number) => void;
  readonly onViewport: (maxScroll: number) => void;
}

type RecordLine =
  | { readonly kind: 'field'; readonly text: string }
  | { readonly kind: 'value'; readonly text: string };

const displayLines = (
  columns: readonly ColumnMeta[],
  row: Row,
  width: number,
): readonly RecordLine[] => {
  if (columns.length === 0) return [{ kind: 'value', text: '(no columns)' }];

  const lines: RecordLine[] = [];
  const valueWidth = Math.max(1, width - 2);
  for (let index = 0; index < columns.length; index += 1) {
    const column = columns[index];
    if (!column) continue;
    const value = row[index] ?? null;
    const formatted = formatCellValue(value);
    const type = column.dataType?.trim() || formatted.type;
    for (const text of wrapByWidth(`${index + 1}  ${column.name}  · ${type}`, width)) {
      lines.push({ kind: 'field', text });
    }
    const valueLines = value === ''
      ? ["''  (empty string)"]
      : withLocalTimeAnnotation(formatted.lines, value, column.temporalKind);
    for (const logical of valueLines) {
      for (const text of wrapByWidth(logical, valueWidth)) {
        lines.push({ kind: 'value', text: `  ${text}` });
      }
    }
  }
  return lines;
};

const RecordViewImpl = ({
  columns,
  row,
  rowNumber,
  truncated,
  notice,
  offset,
  hints,
  termRows,
  termCols,
  onScroll,
  onViewport,
}: Props) => {
  const availableWidth = Math.max(1, termCols - 2);
  const width = Math.min(120, availableWidth);
  const innerWidth = Math.max(1, width - 4);
  const lines = useMemo(
    () => displayLines(columns, row, innerWidth),
    [columns, row, innerWidth],
  );
  const warning = [
    truncated ? 'TRUNCATED · full copy disabled' : '',
    notice,
  ].filter(Boolean).join(' · ');
  const warningLines = warning ? [truncateByWidth(warning, innerWidth)] : [];
  const availableHeight = Math.max(1, termRows - 2);
  const minimumHeight = Math.min(8, availableHeight);
  const height = Math.min(availableHeight, Math.max(minimumHeight, lines.length + warningLines.length + 4));
  const bodyRows = Math.max(0, height - 4 - warningLines.length);
  const { top, maxScroll, visible } = scrollWindow(lines, offset, bodyRows);
  useEffect(() => onViewport(maxScroll), [onViewport, maxScroll]);
  const window = [...visible];
  while (window.length < bodyRows) window.push({ kind: 'value', text: '' });

  const scrollHint = top < maxScroll ? '↓ more  ·  ' : top > 0 ? '↑ more  ·  ' : '';

  return (
    <Overlay
      termRows={termRows}
      termCols={termCols}
      width={width}
      height={height}
      onMouseScroll={(event: MouseEvent) => {
        if (event.scroll?.direction === 'down') onScroll(1);
        else if (event.scroll?.direction === 'up') onScroll(-1);
      }}
    >
      <text wrapMode="none">
        <span bg={theme.accent} fg={theme.onAccent} attributes={TextAttributes.BOLD}>
          {' ⊞ record '}
        </span>
        <b fg={theme.cyan}>{` row ${rowNumber}`}</b>
        <span fg={theme.border}>{` · ${columns.length} columns`}</span>
      </text>
      {warningLines.map((line, index) => (
        <text key={`warning-${index}`} fg={theme.yellow} wrapMode="none">{line}</text>
      ))}
      {window.map((line, index) => (
        <text
          key={`${top + index}-${line.kind}`}
          wrapMode="none"
          selectable={line.kind === 'value'}
          fg={line.kind === 'field' ? theme.cyan : undefined}
          attributes={line.kind === 'field' ? TextAttributes.BOLD : undefined}
        >
          {line.text === '' ? ' ' : line.text}
        </text>
      ))}
      <text fg={theme.border} wrapMode="none">
        {scrollHint}{hints}
      </text>
    </Overlay>
  );
};

export const RecordView = React.memo(RecordViewImpl);
