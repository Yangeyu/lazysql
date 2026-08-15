import React from 'react';
import { TextAttributes } from '@opentui/core';
import type { ActionEntry } from '../keymap/keymap.ts';
import { theme } from '../theme/theme.ts';
import { Overlay } from './Overlay.tsx';

interface Props {
  entries: readonly ActionEntry[];
  query: string;
  index: number;
  termRows: number;
  termCols: number;
  onMove: (delta: number) => void;
  onRun: (entry: ActionEntry) => void;
}

const preferredWidth = 92;

const ActionPaletteImpl = ({
  entries,
  query,
  index,
  termRows,
  termCols,
  onMove,
  onRun,
}: Props) => {
  const width = Math.max(1, Math.min(preferredWidth, termCols - 2));
  const height = Math.max(1, Math.min(termRows, Math.max(7, entries.length + 6)));
  const viewportRows = Math.max(0, height - 6);
  const selected = Math.min(index, Math.max(0, entries.length - 1));
  const top = Math.max(
    0,
    Math.min(
      Math.max(0, entries.length - viewportRows),
      selected - Math.floor(viewportRows / 2),
    ),
  );
  const visible = entries.slice(top, top + viewportRows);
  const position = entries.length > viewportRows
    ? ` · ${selected + 1}/${entries.length}`
    : '';

  return (
    <Overlay
      termRows={termRows}
      termCols={termCols}
      width={width}
      height={height}
      onMouseScroll={(event) => onMove(event.scroll?.direction === 'up' ? -1 : 1)}
    >
      <text attributes={TextAttributes.BOLD} fg={theme.accent} wrapMode="none">
        Actions
      </text>
      <text wrapMode="none">
        <span fg={theme.green}>› </span>
        {query}
        <span fg={theme.accent}>▌</span>
      </text>
      <text> </text>
      {visible.length === 0 ? (
        <text fg={theme.border} wrapMode="none">No matching actions</text>
      ) : visible.map((entry, visibleIndex) => {
        const absoluteIndex = top + visibleIndex;
        const active = absoluteIndex === selected;
        return (
          <text
            key={entry.id}
            wrapMode="none"
            bg={active ? theme.focusBg : undefined}
            fg={active ? theme.focusFg : undefined}
            onMouseDown={(event) => {
              event.stopPropagation();
              onRun(entry);
            }}
          >
            <span fg={active ? theme.accent : theme.green}>{active ? '› ' : '  '}</span>
            <span attributes={TextAttributes.BOLD}>{entry.label}</span>
            <span fg={active ? undefined : theme.border}>{`  ${entry.desc}`}</span>
            <span fg={active ? undefined : theme.cyan}>{`  [${entry.scope} · ${entry.keys}]`}</span>
          </text>
        );
      })}
      <text fg={theme.border} wrapMode="none">
        type to filter · ↑/↓ or tab/⇧tab select · ⏎ run · esc/F1 close{position}
      </text>
    </Overlay>
  );
};

export const ActionPalette = React.memo(ActionPaletteImpl);
