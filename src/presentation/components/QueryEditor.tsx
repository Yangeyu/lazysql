/**
 * QueryEditor — the SQL editor pane (top-right of the workbench). Two gears
 * (ADR 0013): collapsed (default) it is a one-line ECHO BAR — a read-only
 * readout of the statement behind the grid, not focusable, so the grid keeps
 * the screen; expanded (`:` / ^O / ^G) it is the full editing pane below.
 * Mouse press focuses the expanded pane while native drag selection and copy
 * keep working; the collapsed echo bar remains selection-only and never expands.
 *
 * Expanded: ONE bordered panel whose `✦ ask` row, divider and feedback line are
 * PINNED while the SQL editor between them is a multi-line <textarea> that
 * soft-wraps and scrolls within the fixed panel height (ADR 0010):
 *
 *   ╭─────────────────────────────────╮
 *   │ ✦ ask   how many active users?  │   ← NL→SQL input (active on ^G) · pinned
 *   │ SQL> ─────────────────────────── │   ← labeled divider · pinned
 *   │ SELECT count(*)                 │   ┐ SQL <textarea>: the only scroll region
 *   │ FROM users WHERE active         │   ┘ (soft-wrap + vertical scroll)
 *   │ ⇥ users · user_id …             │   ← completions / explanation / error · pinned
 *   ╰─────────────────────────────────╯
 *
 * The <textarea> owns its buffer + cursor (the terminal's, no hand-rolled glyph).
 * The store holds only a MIRROR of the text + caret (`queryText`/`editorCaret`):
 * the widget reports edits via onContentChange/onCursorChange (→ onEditorChange),
 * and programmatic writes (history, NL fill, run-clear) flow the other way — the
 * reconcile effect pushes them into the widget only when the two diverge, so user
 * typing never causes a cursor jump. Enter accepts the selected completion when
 * candidates are visible, and otherwise runs the query; Shift+Enter inserts a
 * newline. Running a query sends its result to the shared grid — the editor
 * never renders results itself (SRP).
 */

import React, { useEffect, useRef } from 'react';
import type {
  InputRenderable,
  KeyEvent,
  TextareaOptions,
  TextareaRenderable,
} from '@opentui/core';
import stringWidth from 'string-width';
import {
  isDestructive,
  type StatementKind,
} from '../../domain/query/classify.ts';
import { theme, INPUT_CURSOR } from '../theme/theme.ts';
import type { CompletionCandidate } from '../completion/sqlCompleter.ts';

/** Enter submits the current editor interaction and Shift+Enter inserts a
 *  newline, overriding OpenTUI's defaults (Enter=newline, ⌥Enter=submit). The
 *  default ⌥Enter binding survives as a second submit key. See ADR 0010. */
const SQL_KEYBINDINGS: NonNullable<TextareaOptions['keyBindings']> = [
  { name: 'return', action: 'submit' },
  { name: 'kpenter', action: 'submit' },
  { name: 'return', shift: true, action: 'newline' },
  { name: 'kpenter', shift: true, action: 'newline' },
];

interface Props {
  /** Expanded = the full editing pane; collapsed = the one-line echo bar. */
  expanded: boolean;
  /** The store's mirror of the editor text (the <textarea> owns the real buffer). */
  queryText: string;
  /** The store's mirror of the caret offset, in JavaScript string indices — used
   *  to reconcile the widget on a programmatic write so the cursor lands where
   *  the action intends. */
  editorCaret: number;
  /** Read-only echo of the statement behind the current grid (browse SQL or the
   *  executed query), shown as the input's dim placeholder while it is empty so
   *  the panel always reflects how the result was produced. */
  statement: string | null;
  /** Editor pane focused; the SQL textarea is active when Ask AI is idle. */
  focused: boolean;
  /** The ask row is active (capturing the NL prompt). */
  asking: boolean;
  /** Submitted prompts for this connection, oldest first. Kept in memory only. */
  nlHistory: readonly string[];
  /** Whether schema completion is on — gates whether completions are advertised. */
  completionsOn: boolean;
  /** The NL prompt was submitted (Enter) — generate SQL from it. */
  onNlSubmit: (prompt: string) => void;
  /** The SQL textarea changed (edit or cursor move) — mirror text + caret to the
   *  store (which re-derives completions). */
  onEditorChange: (text: string, caret: number) => void;
  /** The SQL textarea was submitted (Enter) — accept a candidate or run. */
  onSubmit: () => void;
  completions: readonly CompletionCandidate[];
  completionIndex?: number;
  /** A mouse click accepts the chosen candidate directly. */
  onCompletionClick?: (index: number) => void;
  generating: boolean;
  assistantExplanation: string | null;
  assistantKind: StatementKind | null;
  error: string | null;
  /** Fixed panel height, including its border. */
  height: number;
  /** Content width (panel inner width) — drives the divider. */
  innerWidth: number;
  /** The expanded SQL surface was pressed — leave Ask AI and focus SQL. */
  onPaneClick: () => void;
}

/** Collapse newlines so a value stays on a SINGLE feedback line — otherwise a
 *  multi-line error would overflow the fixed-height pane and push the (pinned)
 *  ask row off the top. */
const oneLine = (s: string): string => s.replace(/\s*\n\s*/g, ' ');

const COMPLETION_SEPARATOR = ' · ';

const completionWindow = (
  candidates: readonly CompletionCandidate[],
  selectedIndex: number,
  width: number,
): readonly { readonly candidate: CompletionCandidate; readonly index: number }[] => {
  if (candidates.length === 0 || width <= 0) return [];

  const selected = Math.max(0, Math.min(selectedIndex, candidates.length - 1));
  const selectedCandidate = candidates[selected];
  if (!selectedCandidate || stringWidth(selectedCandidate.value) > width) return [];

  let start = selected;
  let end = selected + 1;
  let used = stringWidth(selectedCandidate.value);

  while (start > 0 || end < candidates.length) {
    let expanded = false;
    const right = candidates[end];
    if (right) {
      const added = stringWidth(COMPLETION_SEPARATOR) + stringWidth(right.value);
      if (used + added <= width) {
        used += added;
        end += 1;
        expanded = true;
      }
    }

    const left = candidates[start - 1];
    if (left) {
      const added = stringWidth(left.value) + stringWidth(COMPLETION_SEPARATOR);
      if (used + added <= width) {
        used += added;
        start -= 1;
        expanded = true;
      }
    }

    if (!expanded) break;
  }

  return candidates.slice(start, end).map((candidate, offset) => ({
    candidate,
    index: start + offset,
  }));
};

/** OpenTUI 0.4 reports `cursorOffset` in terminal-cell offsets (wide glyphs use
 *  more than one), while every store consumer (`slice`, the completer,
 *  completion replacement) uses JavaScript UTF-16 string indices. Ask the
 *  widget for its prefix instead of duplicating terminal-width rules here. */
const fromWidgetCaret = (ta: TextareaRenderable): number =>
  ta.getTextRange(0, ta.cursorOffset).length;

/** Find the first native offset whose text prefix reaches `stringIndex`. This is
 *  only needed for programmatic writes; ordinary typing already leaves widget
 *  and store carets aligned and takes the cheap `fromWidgetCaret` path. */
const toWidgetCaret = (
  ta: TextareaRenderable,
  text: string,
  stringIndex: number,
): number => {
  const target = Math.max(0, Math.min(stringIndex, text.length));
  if (target === 0) return 0;

  let high = Math.max(1, text.length);
  while (ta.getTextRange(0, high).length < target) high *= 2;

  let low = 0;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (ta.getTextRange(0, mid).length < target) low = mid + 1;
    else high = mid;
  }
  return low;
};

interface NlPromptInputProps {
  history: readonly string[];
  onSubmit: (prompt: string) => void;
}

/** The mounted prompt owns its transient history cursor and unsent draft. */
const NlPromptInput = ({ history, onSubmit }: NlPromptInputProps) => {
  const ref = useRef<InputRenderable | null>(null);
  const index = useRef<number | null>(null);
  const draft = useRef('');

  const replaceText = (value: string): void => {
    const input = ref.current;
    if (!input) return;
    input.setText(value);
    input.cursorOffset = toWidgetCaret(input, value, value.length);
  };

  const navigateHistory = (event: KeyEvent): void => {
    if (
      history.length === 0
      || event.ctrl
      || event.meta
      || event.option
      || event.shift
      || (event.name !== 'up' && event.name !== 'down')
    ) return;

    const input = ref.current;
    if (!input) return;

    if (event.name === 'up') {
      if (index.current === null) {
        draft.current = input.value;
        index.current = history.length - 1;
      } else {
        index.current = Math.max(0, index.current - 1);
      }
      replaceText(history[index.current] ?? '');
      event.preventDefault();
      return;
    }

    if (index.current === null) return;
    if (index.current === history.length - 1) {
      index.current = null;
      replaceText(draft.current);
    } else {
      index.current += 1;
      replaceText(history[index.current] ?? '');
    }
    event.preventDefault();
  };

  return (
    <input
      ref={ref}
      focused
      onKeyDown={navigateHistory}
      onSubmit={onSubmit as never}
      flexGrow={1}
      textColor={theme.cyan}
      cursorStyle={INPUT_CURSOR}
      cursorColor={theme.accent}
    />
  );
};

const QueryEditorImpl = ({
  expanded,
  queryText,
  editorCaret,
  statement,
  focused,
  asking,
  nlHistory,
  completionsOn,
  onNlSubmit,
  onEditorChange,
  onSubmit,
  completions,
  completionIndex = 0,
  onCompletionClick,
  generating,
  assistantExplanation,
  assistantKind,
  error,
  height,
  innerWidth,
  onPaneClick,
}: Props) => {
  const ref = useRef<TextareaRenderable | null>(null);

  // Reconcile the widget-owned buffer with the store mirror ONLY on divergence —
  // i.e. a programmatic write (history recall, NL fill, run-clear, completion).
  // User typing already mirrored text+caret into the store via onEditorChange, so
  // both match here and this is a no-op (no cursor jump). See ADR 0010 §2.
  useEffect(() => {
    const ta = ref.current;
    if (!ta) return;
    if (ta.plainText !== queryText) ta.setText(queryText);
    if (fromWidgetCaret(ta) !== editorCaret) {
      ta.cursorOffset = toWidgetCaret(ta, queryText, editorCaret);
    }
  }, [queryText, editorCaret]);

  const sync = (): void => {
    const ta = ref.current;
    if (ta) {
      const text = ta.plainText;
      onEditorChange(text, fromWidgetCaret(ta));
    }
  };

  const borderColor = asking || generating
    ? theme.magenta
    : focused
      ? theme.borderFocus
      : theme.border;
  const visibleCompletions = completionWindow(completions, completionIndex, innerWidth);

  return (
    <box
      flexDirection="column"
      flexShrink={0}
      width="100%"
      height={height}
      border
      borderStyle="rounded"
      borderColor={borderColor}
      paddingX={1}
      onMouseDown={expanded ? onPaneClick : undefined}
    >
      {/* ── collapsed: the echo bar. The editing rows below stay MOUNTED but
          display:none (`visible`) — a remounting textarea boots a fresh cursor
          and echoes it into the mirror, losing the draft's caret (ADR 0013). ── */}
      {!expanded ? (
        <text wrapMode="none" selectable flexShrink={0}>
          <b fg={theme.magenta}>{'SQL> '}</b>
          {statement ? (
            <span fg={theme.muted}>{oneLine(statement)}</span>
          ) : (
            <span fg={theme.border}>: compose SQL · ^O expand</span>
          )}
          {queryText.trim() ? <span fg={theme.yellow}>{'  (draft)'}</span> : null}
        </text>
      ) : null}

      {/* ── ask row (NL→SQL): a native input while asking, else the hint/echo ── */}
      {!expanded ? null : asking ? (
        <box
          flexDirection="row"
          flexShrink={0}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <text wrapMode="none">
            <b fg={theme.magenta}>✦ ask </b>
          </text>
          <NlPromptInput history={nlHistory} onSubmit={onNlSubmit} />
        </box>
      ) : (
        <text wrapMode="none" selectable flexShrink={0}>
          <b fg={theme.magenta}>✦ ask </b>
          {assistantExplanation ? (
            <span fg={theme.magenta}>
              {oneLine(assistantExplanation)}
              {assistantKind && isDestructive(assistantKind) ? (
                <b fg={theme.red}>
                  {'  '}⚠ {assistantKind.toUpperCase()}
                </b>
              ) : null}
            </span>
          ) : (
            <span fg={theme.border}>press ^G to ask in natural language</span>
          )}
        </text>
      )}

      {/* ── divider, doubling as the SQL editor label (a header, not a per-line
          gutter — the textarea below is full-width) ── */}
      {expanded ? (
        <text wrapMode="none" flexShrink={0}>
          <b fg={theme.magenta}>{'SQL> '}</b>
          <span fg={theme.border}>{'─'.repeat(Math.max(0, innerWidth - 5))}</span>
        </text>
      ) : null}

      {/* ── SQL editor: a multi-line textarea bound to the committed query text;
          the ONLY scroll region — soft-wraps + scrolls within the fixed panel
          while the ask row above stays pinned. Empty → browse statement as a dim
          placeholder. ── */}
      <textarea
        ref={ref}
        visible={expanded}
        initialValue={queryText}
        focused={expanded && focused && !asking && !generating}
        keyBindings={SQL_KEYBINDINGS}
        wrapMode="word"
        onContentChange={sync}
        onCursorChange={sync}
        onSubmit={onSubmit}
        placeholder={statement ?? ''}
        placeholderColor={theme.muted}
        textColor={theme.cyan}
        cursorStyle={INPUT_CURSOR}
        cursorColor={theme.accent}
        flexGrow={1}
      />

      {/* ── feedback: completions / generating / error / hint ── */}
      {!expanded ? null : generating ? (
        <text fg={theme.magenta} wrapMode="none" flexShrink={0}>
          ✦ Generating SQL… · esc cancel
        </text>
      ) : error ? (
        <text fg={theme.red} wrapMode="none" flexShrink={0}>
          error: {oneLine(error)}
        </text>
      ) : focused && !asking && completionsOn && completions.length > 0 ? (
        <box flexDirection="row" flexShrink={0}>
          {visibleCompletions.map(({ candidate, index }, visibleIndex) => {
            const selected = index === completionIndex;
            return (
              <text
                key={`${candidate.kind}:${candidate.value}`}
                wrapMode="none"
                flexShrink={0}
                fg={selected ? theme.focusFg : theme.border}
                bg={selected ? theme.focusBg : undefined}
                onMouseDown={(event) => {
                  event.stopPropagation();
                  onCompletionClick?.(index);
                }}
              >
                {`${visibleIndex > 0 ? COMPLETION_SEPARATOR : ''}${candidate.value}`}
              </text>
            );
          })}
        </box>
      ) : (
        <text fg={theme.border} wrapMode="none" flexShrink={0}>
          {asking
            ? '⏎ generate SQL · ↑/↓ history · esc cancel'
            : focused
              ? `⏎ run · ⇧⏎ newline · ^P/^N hist · ^T compl:${completionsOn ? 'on' : 'off'} · ^G ask · ^O hide · esc grid`
              : ': focus editor · ⏎ run · ^O hide'}
        </text>
      )}
    </box>
  );
};

export const QueryEditor = React.memo(QueryEditorImpl);
