/**
 * ConfirmDialog — the single confirmation surface for every staged write. It
 * floats a centered panel OVER the workbench (like lazygit's prompts) showing the
 * headline, the exact SQL about to run, and any supporting lines (e.g. the objects
 * a CASCADE would also drop). `tone: 'danger'` paints the border red for
 * irreversible/bulk operations. Pure projection of the store's `pending` slice;
 * the y/n keys live in the keymap's `confirm` context, not here.
 */

import React, { useEffect } from 'react';
import { TextAttributes, type MouseEvent } from '@opentui/core';
import type { PendingChoice } from '../app/store.ts';
import { theme } from '../theme/theme.ts';
import { Overlay, dialogWidth } from './Overlay.tsx';
import { scrollWindow } from './scrollWindow.ts';
import { truncateByWidth, wrapByWidth } from './wrapText.ts';

interface Props {
  title: string;
  statement?: string;
  details?: readonly string[];
  tone: 'normal' | 'danger';
  /** An inline single-choice (segmented radio), e.g. the export format; `f` cycles it. */
  choice?: PendingChoice;
  termRows: number;
  termCols: number;
  offset: number;
  onScroll: (delta: number) => void;
  onViewport: (maxScroll: number) => void;
}

type BodyRow =
  | { readonly kind: 'blank' }
  | { readonly kind: 'statement'; readonly text: string }
  | { readonly kind: 'label'; readonly text: string }
  | { readonly kind: 'detail'; readonly text: string }
  | { readonly kind: 'choice' };

const ConfirmDialogImpl = ({
  title,
  statement,
  details,
  tone,
  choice,
  termRows,
  termCols,
  offset,
  onScroll,
  onViewport,
}: Props) => {
  const danger = tone === 'danger';
  const accent = danger ? theme.red : theme.accent;

  const width = dialogWidth(termCols);
  const innerW = Math.max(1, width - 4); // border (2) + paddingX (2)

  const deps = details ?? [];
  const body: BodyRow[] = [
    ...(statement
      ? [
          { kind: 'blank' } as const,
          ...statement.split('\n').flatMap((line) =>
            wrapByWidth(line, innerW).map((text): BodyRow => ({ kind: 'statement', text })),
          ),
        ]
      : []),
    ...(choice ? [{ kind: 'blank' } as const, { kind: 'choice' } as const] : []),
    ...(deps.length > 0
      ? [
          { kind: 'blank' } as const,
          { kind: 'label', text: 'also drops:' } as const,
          ...deps.flatMap((detail) =>
            wrapByWidth(detail, Math.max(1, innerW - 4)).map(
              (text, i): BodyRow => ({ kind: 'detail', text: `${i === 0 ? '  • ' : '    '}${text}` }),
            ),
          ),
        ]
      : []),
    { kind: 'blank' },
  ];
  // Border (2) + fixed header + fixed footer.
  const height = Math.max(3, Math.min(termRows, body.length + 4));
  const viewportRows = Math.max(0, height - 4);
  const window = scrollWindow(body, offset, viewportRows);
  useEffect(() => onViewport(window.maxScroll), [onViewport, window.maxScroll]);

  return (
    <Overlay
      termRows={termRows}
      termCols={termCols}
      width={width}
      height={height}
      borderColor={accent}
      onMouseScroll={(event: MouseEvent) =>
        onScroll(event.scroll?.direction === 'up' ? -1 : 1)
      }
    >
      <text wrapMode="none">
        <span bg={accent} fg={theme.onAccent} attributes={TextAttributes.BOLD}>
          {danger ? ' ⚠ confirm ' : ' confirm '}
        </span>
        <b>{` ${truncateByWidth(title, Math.max(1, innerW - (danger ? 13 : 10)))}`}</b>
      </text>
      {window.visible.map((row, i) =>
        row.kind === 'blank' ? (
          <text key={window.top + i}> </text>
        ) : row.kind === 'choice' && choice ? (
          <text key={window.top + i} wrapMode="none">
            <span fg={theme.border}>{`${choice.label}   `}</span>
            {choice.options.map((o) => {
              const selected = o === choice.selected;
              return (
                <React.Fragment key={o}>
                  <span bg={selected ? theme.focusBg : undefined} fg={selected ? theme.focusFg : theme.border}>
                    {`${selected ? '›' : ' '} ${o} `}
                  </span>
                  {'  '}
                </React.Fragment>
              );
            })}
          </text>
        ) : row.kind === 'choice' ? (
          <text key={window.top + i}> </text>
        ) : row.kind === 'statement' ? (
          <text key={window.top + i} wrapMode="none" fg={theme.cyan} selectable>{row.text || ' '}</text>
        ) : (
          <text key={window.top + i} wrapMode="none" fg={row.kind === 'detail' ? theme.yellow : theme.border}>{row.text}</text>
        ),
      )}
      <text wrapMode="none" fg={theme.border}>
        {window.maxScroll > 0 ? <span>{`j/k scroll ${window.top + 1}-${window.top + window.visible.length}/${body.length}  ·  `}</span> : null}
        <span fg={theme.green}>y</span> confirm{'  ·  '}
        <span fg={theme.green}>n</span> cancel
        {choice ? (
          <span>
            {'  ·  '}
            <span fg={theme.green}>f</span>
            {` ${choice.label}`}
          </span>
        ) : null}
      </text>
    </Overlay>
  );
};

export const ConfirmDialog = React.memo(ConfirmDialogImpl);
