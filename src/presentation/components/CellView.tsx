/**
 * CellView — the full-cell inspector, which both READS and EDITS a cell in the
 * same floating panel (ADR 0011). It floats a centered panel OVER the grid:
 *
 *   • view mode: the cell's value, structurally formatted (pretty JSON), with
 *     explicit read-only/truncation labels and scrolling for tall content.
 *   • edit mode: a focused <textarea> seeded with the store-computed text or an
 *     explicit NULL state. Canonical JSON alone is pretty-printed; Enter remains
 *     a newline, so multi-line values stay editable.
 *
 * The panel adapts to the value up to a terminal-relative cap; scrolling never
 * changes its geometry for the same opened value.
 * Pure projection of the store's cell inspector state; the store keeps no edit draft
 * — submitEdit reads the widget's text on save. Shortcut behaviour and the
 * rendered footer both come from the keymap; App passes the current `hints`.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import stringWidth from 'string-width';
import {
  TextAttributes,
  type KeyEvent,
  type MouseEvent,
  type TextareaOptions,
  type TextareaRenderable,
} from '@opentui/core';
import type {
  CellValue,
  TemporalKind,
} from '../../domain/datasource/ResultSet.ts';
import type { CellTextDraft } from '../app/store.ts';
import { formatCellValue } from './cellFormat.ts';
import { truncateByWidth, wrapByWidth } from './wrapText.ts';
import { theme, INPUT_CURSOR } from '../theme/theme.ts';
import { Overlay } from './Overlay.tsx';
import { withLocalTimeAnnotation } from './localTime.ts';
import { scrollWindow } from './scrollWindow.ts';

/** ^S saves; Enter stays a newline (the textarea default) so multi-line values
 *  are editable. See ADR 0011. */
const CELL_EDIT_KEYBINDINGS: NonNullable<TextareaOptions['keyBindings']> = [
  { name: 's', ctrl: true, action: 'submit' },
];

interface CommonProps {
  column: string;
  value: CellValue;
  /** Adapter-declared time meaning; only an instant gains a local annotation. */
  temporalKind?: TemporalKind;
  readOnly?: boolean;
  truncated?: boolean;
  notice?: string;
  offset: number;
  /** Keymap-generated shortcuts for the active cell context. */
  hints: string;
  termRows: number;
  termCols: number;
  /** Wheel/trackpad scrolled the value (+1 down / −1 up) — view mode only. */
  onScroll: (delta: number) => void;
  /** Report the view-mode scroll range so the store can clamp input. */
  onViewport: (maxScroll: number) => void;
  /** The edit was saved (^S) — explicit NULL or text to stage as an update. */
  onEditSubmit: (draft: CellTextDraft) => void;
}

type Props = CommonProps &
  (
    | {
        mode: 'view';
        seed?: never;
        allowNull?: never;
        allowEmpty?: never;
      }
    | {
        mode: 'edit';
        /** Raw/pretty text or database NULL; the two never share a sentinel. */
        seed: CellTextDraft;
        allowNull: boolean;
        allowEmpty: boolean;
      }
  );

const CellViewImpl = ({
  column,
  value,
  temporalKind,
  readOnly,
  truncated,
  notice,
  offset,
  mode,
  seed,
  allowNull,
  allowEmpty,
  hints,
  termRows,
  termCols,
  onScroll,
  onViewport,
  onEditSubmit,
}: Props) => {
  const editRef = useRef<TextareaRenderable | null>(null);
  const initialNull = mode === 'edit' && seed.kind === 'null';
  const nullDraftRef = useRef(initialNull);
  const [isNull, setIsNull] = useState(initialNull);
  const setNullDraft = (next: boolean): void => {
    nullDraftRef.current = next;
    setIsNull(next);
  };
  // Seed the caret at the end of the value so typing appends (matching the old
  // inline editor); only relevant while editing.
  useEffect(() => {
    const ta = editRef.current;
    if (mode === 'edit' && ta) ta.cursorOffset = ta.plainText.length;
  }, [mode]);

  const handleEditKey = (event: KeyEvent): void => {
    const textarea = editRef.current;
    if (!textarea || !event.ctrl) return;
    if (event.name === 'n' && allowNull) {
      setNullDraft(true);
      textarea.setText('');
      event.preventDefault();
      event.stopPropagation();
    } else if (event.name === 'e' && allowEmpty) {
      setNullDraft(false);
      textarea.setText('');
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const { type, lines } = useMemo(() => {
    const formatted = formatCellValue(value);
    return mode === 'view'
      ? {
          ...formatted,
          lines: withLocalTimeAnnotation(
            formatted.lines,
            value,
            temporalKind,
          ),
        }
      : formatted;
  }, [mode, temporalKind, value]);
  const truncationLabel = [
    truncated ? 'TRUNCATED · full copy disabled' : '',
    notice,
  ].filter(Boolean).join(' · ');
  const availableWidth = Math.max(1, termCols - 2);
  const naturalWidth = Math.max(
    20,
    stringWidth(column) + stringWidth(type) + 14,
    stringWidth(hints) + 4,
    stringWidth(truncationLabel) + 4,
    ...lines.map((line) => stringWidth(line) + 4),
  );
  const width = Math.min(100, availableWidth, naturalWidth);
  const innerW = Math.max(1, width - 4); // border (2) + paddingX (2)
  const display = useMemo(
    () => lines.flatMap((ln) => wrapByWidth(ln, innerW)),
    [lines, innerW],
  );
  const warningLines = truncationLabel ? [truncateByWidth(truncationLabel, innerW)] : [];
  const availableHeight = Math.max(1, termRows - 2);
  const minimumHeight = Math.min(8, availableHeight);
  const viewHeight = Math.min(availableHeight, Math.max(minimumHeight, display.length + warningLines.length + 4));
  const editHeight = Math.min(
    availableHeight,
    Math.max(minimumHeight, Math.floor(termRows * 0.7)),
  );
  const height = mode === 'edit' ? editHeight : viewHeight;
  const bodyRows = Math.max(0, height - 4 - (mode === 'view' ? warningLines.length : 0));
  const viewWindow = scrollWindow(display, offset, bodyRows);
  useEffect(() => {
    if (mode === 'view') onViewport(viewWindow.maxScroll);
  }, [mode, onViewport, viewWindow.maxScroll]);

  const titleRow = (tag?: React.ReactNode) => (
    <text wrapMode="none">
      <span bg={theme.accent} fg={theme.onAccent} attributes={TextAttributes.BOLD}>
        {' ⊞ cell '}
      </span>
      <b fg={theme.cyan}>
        {' '}
        {column}
      </b>
      {tag}
    </text>
  );

  if (mode === 'edit') {
    return (
      <Overlay termRows={termRows} termCols={termCols} width={width} height={height} borderColor={theme.magenta}>
        {titleRow(
          <span fg={theme.magenta} attributes={TextAttributes.BOLD}>
            {`   edit${isNull ? ' · NULL' : ''}`}
          </span>,
        )}
        <textarea
          ref={editRef}
          initialValue={seed.kind === 'value' ? seed.text : ''}
          placeholder={isNull ? 'NULL — type to replace' : null}
          focused
          keyBindings={CELL_EDIT_KEYBINDINGS}
          wrapMode="word"
          onKeyDown={handleEditKey}
          onContentChange={() => {
            if (nullDraftRef.current && (editRef.current?.plainText ?? '') !== '') {
              setNullDraft(false);
            }
          }}
          onSubmit={() =>
            onEditSubmit(
              nullDraftRef.current
                ? { kind: 'null' }
                : { kind: 'value', text: editRef.current?.plainText ?? '' },
            )
          }
          textColor={theme.cyan}
          cursorStyle={INPUT_CURSOR}
          cursorColor={theme.accent}
          flexGrow={1}
        />
        <text fg={theme.border} wrapMode="none">
          {hints}
        </text>
      </Overlay>
    );
  }

  // ── view mode ── (`display` wraps each logical line to the panel width by
  // display columns, so CJK wraps instead of clipping and horizontal overflow
  // becomes more rows, not hidden text.)
  const { top, maxScroll: maxOffset, visible } = viewWindow;
  // Pad the window to a constant length so the footer never shifts row.
  const window = [...visible];
  while (window.length < bodyRows) window.push('');

  return (
    <Overlay
      termRows={termRows}
      termCols={termCols}
      width={width}
      height={height}
      onMouseScroll={(e: MouseEvent) => {
        if (e.scroll?.direction === 'down') onScroll(1);
        else if (e.scroll?.direction === 'up') onScroll(-1);
      }}
    >
      {titleRow(
        <span fg={theme.border}>
          {'  '}
          {type}
          {readOnly ? ' · read-only' : ''}
          {display.length > bodyRows
            ? `  ·  ${top + 1}-${Math.min(top + bodyRows, display.length)}/${display.length}`
            : ''}
        </span>,
      )}
      {warningLines.map((line, index) => (
        <text key={`warning-${index}`} fg={theme.yellow} wrapMode="none">{line}</text>
      ))}
      {window.map((ln, i) => (
        <text key={top + i} wrapMode="none" selectable>
          {ln === '' ? ' ' : ln}
        </text>
      ))}
      <text fg={theme.border} wrapMode="none">
        {top < maxOffset ? '↓ more  ·  ' : ''}{hints}
      </text>
    </Overlay>
  );
};

export const CellView = React.memo(CellViewImpl);
