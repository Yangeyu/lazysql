/**
 * ErrorOverlay — the error dialog, popped automatically on a failure: the full
 * message plus the driver's own facts (error code, verbatim detail, the
 * original message when the one-liner was reworded), wrapped instead of
 * truncated. Tall diagnostics use the same store-owned vertical window as the
 * confirm dialog; esc / ⏎ dismisses and j/k or the wheel scrolls.
 */

import React, { useEffect } from 'react';
import type { MouseEvent } from '@opentui/core';
import { TextAttributes } from '@opentui/core';
import type { AppError } from '../app/appError.ts';
import { theme } from '../theme/theme.ts';
import { Overlay, dialogWidth } from './Overlay.tsx';
import { wrapByWidth } from './wrapText.ts';
import { scrollWindow } from './scrollWindow.ts';

interface Props {
  error: AppError;
  termRows: number;
  termCols: number;
  offset: number;
  onScroll: (delta: number) => void;
  onViewport: (maxScroll: number) => void;
}

const LABEL_COL = 8;

/** Wrap a possibly multi-line value into display rows of at most `width`. */
const rowsOf = (text: string, width: number): string[] =>
  text.split('\n').flatMap((line) => wrapByWidth(line, width));

/** One labelled fact: the label shows on the first row, continuations indent. */
interface FactRow {
  readonly label: string;
  readonly text: string;
}

const fact = (label: string, text: string, width: number): FactRow[] =>
  rowsOf(text, width).map((row, i) => ({ label: i === 0 ? label : '', text: row }));

type BodyRow =
  | { readonly kind: 'message'; readonly text: string }
  | { readonly kind: 'fact'; readonly label: string; readonly text: string }
  | { readonly kind: 'blank' };

const ErrorOverlayImpl = ({
  error,
  termRows,
  termCols,
  offset,
  onScroll,
  onViewport,
}: Props) => {
  const width = dialogWidth(termCols);
  const bodyWidth = Math.max(1, width - 4); // border + paddingX

  const message = rowsOf(error.message, bodyWidth);
  const facts: FactRow[] = [
    ...(error.code !== undefined ? fact('code', error.code, Math.max(1, bodyWidth - LABEL_COL)) : []),
    ...(error.detail !== undefined ? fact('detail', error.detail, Math.max(1, bodyWidth - LABEL_COL)) : []),
    ...(error.raw !== undefined ? fact('driver', error.raw, Math.max(1, bodyWidth - LABEL_COL)) : []),
  ];

  const body: BodyRow[] = [
    ...message.map((text): BodyRow => ({ kind: 'message', text })),
    ...(facts.length > 0
      ? [
          { kind: 'blank' } as const,
          ...facts.map((row): BodyRow => ({ kind: 'fact', ...row })),
        ]
      : []),
  ];
  // Border (2) + title + blank + footer = five fixed rows.
  const height = Math.max(3, Math.min(termRows, body.length + 5));
  const viewportRows = Math.max(0, height - 5);
  const window = scrollWindow(body, offset, viewportRows);
  useEffect(() => onViewport(window.maxScroll), [onViewport, window.maxScroll]);

  return (
    <Overlay
      termRows={termRows}
      termCols={termCols}
      width={width}
      height={height}
      borderColor={theme.red}
      onMouseScroll={(event: MouseEvent) =>
        onScroll(event.scroll?.direction === 'up' ? -1 : 1)
      }
    >
      <text attributes={TextAttributes.BOLD} fg={theme.red}>
        ⚠  Error
      </text>
      <text> </text>
      {window.visible.map((row, i) =>
        row.kind === 'blank' ? (
          <text key={window.top + i}> </text>
        ) : row.kind === 'fact' ? (
          <text key={window.top + i} wrapMode="none">
            <span fg={theme.yellow}>{row.label.padEnd(LABEL_COL)}</span>
            {row.text}
          </text>
        ) : (
          <text key={window.top + i} wrapMode="none">{row.text}</text>
        ),
      )}
      <text fg={theme.border} wrapMode="none">
        {window.maxScroll > 0 ? `j/k scroll ${window.top + 1}-${window.top + window.visible.length}/${body.length} · ` : ''}esc/⏎ close
      </text>
    </Overlay>
  );
};

export const ErrorOverlay = React.memo(ErrorOverlayImpl);
