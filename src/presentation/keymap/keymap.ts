/**
 * Keymap — the single source of truth for every keybinding: its documentation
 * AND its behaviour. Each row carries the key(s) to match (`match`), how to draw
 * them (`keys`/`hint`/`desc`), and what they do (`run`). The dispatcher
 * (`dispatchKey`) and the displays (`footerHints`/`helpGroups`) read the very
 * same rows, so a binding is defined once and the footer, the `?` overlay, and
 * the actual behaviour can never drift. Adding a feature is adding one row.
 *
 * `run` receives the live store state (every action hangs off it) and a small
 * env for the effects the store doesn't own (quit / clipboard / debug console),
 * injected at the composition root. Capability
 * gates (`enabled`) decide both whether a binding shows AND whether it fires, so a
 * key that isn't advertised genuinely does nothing.
 */

import { decodePasteBytes, stripAnsiSequences } from '@opentui/core';
import type { KeyEvent, PasteEvent } from '@opentui/core';
import { formatRecordJson } from '../../domain/export/RowFormatter.ts';
import type { AppState, Focus, Mode, SurfaceKind, MainTab } from '../app/store.ts';
import type { EnumPickerState } from '../app/slices/rowInsert.ts';
import { errorDialogShowing } from '../app/appError.ts';
import { printableChar } from '../input/keys.ts';
import { formatCellValue } from '../components/cellFormat.ts';

/** The focus/mode the UI is in — selects which group of keys is active. */
export type KeyContext =
  | 'sidebar'
  | 'grid'
  | 'ddl'
  | 'editor'
  | 'filter'
  | 'treeFilter'
  | 'confirm'
  | 'rowInsert'
  | 'enumPick'
  | 'referencePicker'
  | 'referenceSearch'
  | 'connform'
  | 'record'
  | 'valueLoad'
  | 'cell'
  | 'cellEdit'
  | 'cellChoice'
  | 'exporting'
  | 'querying'
  | 'generating'
  | 'nl';

/** Runtime flags that gate context-dependent bindings (capability-driven). */
export interface KeyFlags {
  readonly queryable: boolean;
  readonly nlAvailable: boolean;
  /** The current browse object exposes the complete relational insert contract. */
  readonly insertAvailable: boolean;
  /** A retained error can be reopened after its automatic dialog was closed. */
  readonly errorAvailable: boolean;
  /** A committed grid filter has a one-level browse/cell return point. */
  readonly filterReturnAvailable: boolean;
  /** A database-rejected statement is present, so `^F` can ask AI to repair. */
  readonly repairAvailable: boolean;
  /** The inspected value can enter the local cell editor. */
  readonly cellEditAvailable: boolean;
  /** The inspected cell or record is complete and safe to copy in full. */
  readonly inspectorCopyAvailable: boolean;
  /** The active text cell editor can bind database NULL explicitly. */
  readonly cellNullAvailable: boolean;
  /** The active text cell editor can bind an empty string explicitly. */
  readonly cellEmptyAvailable: boolean;
  /** The open parent selector can clear a nullable cell relation. */
  readonly referenceClearAvailable: boolean;
}

export type KeyFlagInput = Pick<
  AppState,
  | 'queryable'
  | 'nlAvailable'
  | 'insertable'
  | 'current'
  | 'error'
  | 'surface'
  | 'filterReturnPoint'
  | 'queryFailure'
  | 'inspector'
  | 'referencePicker'
>;

/** Project store state into the capability gates shared by rendering and input
 *  dispatch, so advertised commands and executable commands cannot diverge. */
export const deriveKeyFlags = (s: KeyFlagInput): KeyFlags => ({
  queryable: s.queryable,
  nlAvailable: s.nlAvailable,
  insertAvailable:
    s.insertable && s.surface === 'browse' && s.current?.kind === 'table',
  errorAvailable: s.error !== null,
  filterReturnAvailable: s.surface === 'browse' && s.filterReturnPoint !== null,
  repairAvailable: s.nlAvailable && s.queryFailure !== null,
  cellEditAvailable:
    s.inspector?.kind === 'cell' && s.inspector.mode === 'view' && !s.inspector.readOnly,
  inspectorCopyAvailable:
    (s.inspector?.kind === 'cell' && s.inspector.mode === 'view' && !s.inspector.truncated) ||
    (s.inspector?.kind === 'record' && !s.inspector.truncated),
  cellNullAvailable:
    s.inspector?.kind === 'cell' &&
    s.inspector.mode === 'edit' &&
    s.inspector.editor.kind === 'text' &&
    s.inspector.editor.allowNull,
  cellEmptyAvailable:
    s.inspector?.kind === 'cell' &&
    s.inspector.mode === 'edit' &&
    s.inspector.editor.kind === 'text' &&
    s.inspector.editor.allowEmpty,
  referenceClearAvailable: s.referencePicker?.request.onClear !== undefined,
});

/** The effects a binding may need that the store doesn't own: leaving the
 *  renderer, and writing to the system clipboard (an out-of-store side effect,
 *  injected at the composition root like `quit`). */
export interface DispatchEnv {
  readonly quit: () => void;
  readonly copy: (text: string) => void;
  /** Show/hide OpenTUI's runtime console for logs and unhandled errors. Expected
   *  operation failures stay in the app-owned error dialog instead. */
  readonly toggleConsole: () => void;
}

/** The minimal slice of UI state that selects the active key context. */
export interface ContextInput {
  /** The active inspector owns input, including while a referenced value loads. */
  readonly inspector:
    | {
        readonly kind: 'cell';
        readonly mode: 'view' | 'edit';
        readonly editor?: { readonly kind: 'text' | 'choice' };
      }
    | { readonly kind: 'record' | 'valueLoad' }
    | null;
  readonly mode: Mode;
  readonly focus: Focus;
  readonly surface: SurfaceKind;
  readonly mainTab: MainTab;
  readonly referencePicker?: { readonly phase: 'list' | 'search' } | null;
  readonly rowInsert?: { readonly picker?: EnumPickerState | null } | null;
}

/**
 * Which context's keys are active, as one linear precedence (highest first): an
 * running cancellable work owns input, then modal selectors/forms, an open cell
 * inspector, input modes, and pane focus — and a browsed object showing its DDL is its own
 * static context (only the tab toggle + globals apply). Pure: the single
 * definition of "where are we", shared by the dispatcher and the footer/help.
 */
export const deriveContext = (s: ContextInput): KeyContext => {
  // One linear precedence, highest first — read top to bottom.
  if (s.mode === 'exporting') return 'exporting'; // a running export owns input (esc cancels)
  if (s.mode === 'querying') return 'querying';
  if (s.mode === 'generating') return 'generating';
  if (s.referencePicker?.phase === 'search') {
    return 'referenceSearch';
  }
  if (s.referencePicker) return 'referencePicker';
  if (s.rowInsert?.picker) return 'enumPick';
  if (s.mode === 'rowInsert') return 'rowInsert';
  if (s.inspector?.kind === 'valueLoad') return 'valueLoad';
  if (s.inspector?.kind === 'record') return 'record';
  if (s.inspector?.kind === 'cell' && s.inspector.mode === 'edit') {
    return s.inspector.editor?.kind === 'choice' ? 'cellChoice' : 'cellEdit';
  }
  if (s.inspector?.kind === 'cell') return 'cell';
  if (s.mode === 'connform') return 'connform';
  if (s.mode === 'filter') return 'filter';
  if (s.mode === 'treeFilter') return 'treeFilter';
  if (s.mode === 'confirm') return 'confirm';
  if (s.mode === 'nl') return 'nl';
  if (s.focus === 'editor') return 'editor';
  if (s.focus === 'sidebar') return 'sidebar';
  if (s.surface === 'browse' && s.mainTab === 'ddl') return 'ddl';
  return 'grid';
};

export interface KeyBinding {
  /** Display form of the key(s), e.g. '⏎', 'j/k', '^G'. */
  readonly keys: string;
  /** Short label for the compact footer, e.g. 'open'. */
  readonly hint: string;
  /** Fuller one-line description for the help overlay. */
  readonly desc: string;
  /** Tokens this binding fires on: a key name ('up', 'return'), a shifted named
   *  key ('⇧tab'), a literal glyph ('k', ':', ' '), or a control chord ('^g'). Any one matching triggers it.
   *  Omitted for a documentation-only row — a key a focused native widget owns
   *  (e.g. ⏎ submits an <input>), shown in the footer/help but not dispatched. */
  readonly match?: readonly string[];
  /** What the binding does. Reads/acts on the live store state; `env` covers the
   *  non-store effects (quit/copy/console). Async actions are fired and not
   *  awaited. A native-widget row may omit `match` but retain `run` so the same
   *  command remains available through F1. */
  readonly run?: (s: AppState, env: DispatchEnv) => void;
  /** When present, the binding shows AND fires only if this predicate holds. */
  readonly enabled?: (f: KeyFlags) => boolean;
  /** Prevent the focused native widget from also handling this application key. */
  readonly consume?: boolean;
  /** Show this binding in the compact footer — the curated "common few". When a
   *  context declares none, the footer falls back to all of them. The `?` overlay
   *  always lists everything regardless of this flag. */
  readonly primary?: boolean;
  /** Exact compact wording when `keys + hint` would hide the current escape or
   *  transition semantics. */
  readonly footer?: string;
}

/** Text entry for a field with no native <input> of its own — only the
 *  connection form's masked secret field, which is store-rendered as bullets.
 *  Kept off the documented `bindings` so it never clutters the footer. */
export interface TextEntry {
  readonly onInsert: (s: AppState, text: string) => void;
  readonly onErase: (s: AppState) => void;
}

export interface KeyGroup {
  readonly title: string;
  readonly bindings: readonly KeyBinding[];
  readonly text?: TextEntry;
}

/** Keys available whenever the UI isn't capturing text — i.e. the navigational
 *  contexts (tree / grid / ddl). They never apply while typing, so `:` and `q`
 *  stay literal in the editor and the prompts. */
const ERROR_DETAILS: KeyBinding = {
  keys: '!',
  hint: 'details',
  desc: 'Show the last error details',
  match: ['!'],
  enabled: (f) => f.errorAvailable,
  primary: true,
  run: (s) => s.setErrorDetails(true),
};

const REPAIR_FAILED_QUERY: KeyBinding = {
  keys: '^F',
  hint: 'fix',
  desc: 'Ask AI to rewrite the failed SQL (sends it with the database error)',
  match: ['^f'],
  enabled: (f) => f.repairAvailable,
  primary: true,
  run: (s) => void s.repairFailedQuery(),
};

const ACTION_SEARCH: KeyBinding = {
  keys: 'F1',
  hint: 'actions',
  desc: 'Search and run available actions',
  match: ['f1'],
  run: (s) => s.openActions(),
};

const GLOBAL: readonly KeyBinding[] = [
  ERROR_DETAILS,
  { keys: '`', hint: 'conn', desc: 'Switch connection (back to picker)', match: ['`'], run: (s) => s.disconnect() },
  { keys: ':', hint: 'sql', desc: 'Open the SQL query editor', match: [':'], enabled: (f) => f.queryable, primary: true, run: (s) => s.focusPane('editor') },
  { keys: '^O', hint: 'sql pane', desc: 'Expand / collapse the SQL editor (collapsed: a one-line echo of the current SQL)', match: ['^o'], enabled: (f) => f.queryable, run: (s) => s.toggleEditorExpanded() },
  { keys: '^G', hint: 'ask AI', desc: 'Ask in natural language (opens the SQL editor)', match: ['^g'], enabled: (f) => f.queryable && f.nlAvailable, primary: true, run: (s) => s.beginNl() },
  REPAIR_FAILED_QUERY,
  { keys: 'tab', hint: 'pane', desc: 'Toggle focus: tree ↔ results', match: ['tab'], run: (s) => s.cycleFocus() },
  // Direct pane jumps (vim-style). ^H needs the kitty keyboard protocol — legacy
  // terminals send it as backspace; degrades silently there (ADR 0007).
  { keys: '^H', hint: 'tree', desc: 'Focus the connections tree', match: ['^h'], run: (s) => s.focusPane('sidebar') },
  { keys: '^L', hint: 'results', desc: 'Focus the results grid', match: ['^l'], run: (s) => s.focusPane('grid') },
  { keys: '?', hint: 'help', desc: 'Toggle this help', match: ['?'], run: (s) => s.toggleHelp() },
  { keys: 'q', hint: 'quit', desc: 'Quit lazysql', match: ['q'], run: (_s, env) => env.quit() },
  // Plain _/+ are global only in navigational contexts; text inputs keep them literal.
  { keys: '_', hint: 'shrink', desc: 'Shrink the connections sidebar', match: ['_'], run: (s) => s.narrowSidebar() },
  { keys: '+', hint: 'widen', desc: 'Widen the connections sidebar', match: ['+'], run: (s) => s.widenSidebar() },
  { keys: 'F12', hint: 'console', desc: 'Toggle the runtime debug console (logs and unhandled errors)', match: ['f12'], run: (_s, env) => env.toggleConsole() },
];

const GROUPS: Record<KeyContext, KeyGroup> = {
  sidebar: {
    title: 'Tree',
    bindings: [
      { keys: '↑/↓ k/j', hint: 'move', desc: 'Move the selection', match: ['up', 'k'], run: (s) => s.treeUp() },
      { keys: '↑/↓ k/j', hint: 'move', desc: 'Move the selection', match: ['down', 'j'], run: (s) => s.treeDown() },
      { keys: '⏎/space', hint: 'open', desc: 'Expand/collapse a node · open an object', match: ['return', ' '], primary: true, run: (s) => void s.treeToggle() },
      { keys: 'a', hint: 'all', desc: 'Browse the selected table — clean SELECT *', match: ['a'], primary: true, run: (s) => s.browseSelected() },
      { keys: '/ f', hint: 'filter', desc: 'Filter objects by name (live-narrows the tree)', match: ['/', 'f'], primary: true, run: (s) => s.beginTreeFilter() },
      { keys: 'v', hint: 'mark', desc: 'Mark/unmark this table for a batch export (multi-select)', match: ['v'], primary: true, run: (s) => s.toggleMark() },
      { keys: 'X', hint: 'export', desc: 'Export: marked tables, else all tables under the node (schema/category), else this one', match: ['X'], primary: true, run: (s) => s.exportSelectedTable() },
      { keys: 'esc', hint: 'clear', footer: 'esc clear filter/marks', desc: 'Clear the tree filter, else the export marks', match: ['escape'], run: (s) => (s.treeFilter ? s.clearTreeFilter() : s.clearMarks()) },
      { keys: 'g/G', hint: 'top/end', desc: 'Jump to the first / last row', match: ['g'], run: (s) => s.treeTop() },
      { keys: 'g/G', hint: 'top/end', desc: 'Jump to the first / last row', match: ['G'], run: (s) => s.treeBottom() },
      { keys: '→/l', hint: 'expand', desc: 'Expand a node · open an object', match: ['right', 'l'], run: (s) => void s.treeExpand() },
      { keys: '←/h', hint: 'collapse', desc: 'Collapse a node · jump to parent', match: ['left', 'h'], run: (s) => s.treeCollapse() },
      { keys: 'D', hint: 'ddl', desc: 'Open the object showing its DDL/structure', match: ['D'], run: (s) => void s.treeShowDdl() },
      { keys: 'd', hint: 'drop', desc: 'Draft a DROP for the object in the editor (review, then run)', match: ['d'], enabled: (f) => f.queryable, primary: true, run: (s) => s.draftDrop() },
      { keys: 'r', hint: 'refresh', desc: 'Reload connections and re-read the object tree', match: ['r'], run: (s) => void s.refresh() },
      { keys: 'n', hint: 'new', desc: 'New connection', match: ['n'], primary: true, run: (s) => s.beginNewConnection() },
      { keys: 'e', hint: 'edit', desc: 'Edit the selected connection’s config', match: ['e'], run: (s) => s.beginEditConnection() },
      { keys: 'x', hint: 'remove', desc: 'Remove the selected connection (profile + saved password)', match: ['x'], run: (s) => s.beginRemoveConnection() },
    ],
  },
  grid: {
    title: 'Data grid',
    bindings: [
      { keys: '↑/↓ k/j', hint: 'row', desc: 'Move the row cursor', match: ['up', 'k'], run: (s) => s.gridUp() },
      { keys: '↑/↓ k/j', hint: 'row', desc: 'Move the row cursor', match: ['down', 'j'], run: (s) => s.gridDown() },
      { keys: '←/→ h/l', hint: 'col', desc: 'Move the column cursor · scroll wide tables', match: ['left', 'h'], run: (s) => s.gridLeft() },
      { keys: '←/→ h/l', hint: 'col', desc: 'Move the column cursor · scroll wide tables', match: ['right', 'l'], run: (s) => s.gridRight() },
      { keys: '⏎', hint: 'inspect', desc: 'Inspect the selected value', match: ['return'], primary: true, run: (s) => void s.openValue() },
      { keys: 'v', hint: 'record', desc: 'Inspect every value in the current row', match: ['v'], primary: true, run: (s) => void s.openRecord() },
      {
        keys: 'y',
        hint: 'copy',
        desc: 'Copy the full cell value to the clipboard; open referenced previews first',
        match: ['y'],
        primary: true,
        run: (s, env) => {
          if (s.result?.valueRefs?.[s.gridRow]?.[s.gridCol]) {
            void s.openValue();
            return;
          }
          const row = s.result?.rows[s.gridRow];
          const column = s.result?.columns[s.gridCol];
          if (row && column) {
            env.copy(formatCellValue(row[s.gridCol] ?? null).lines.join('\n'));
          }
        },
      },
      { keys: 'a', hint: 'all', desc: 'Browse the selected table — clean SELECT *', match: ['a'], run: (s) => s.browseSelected() },
      { keys: 'g/G', hint: 'top/end', desc: 'Jump to the first / last loaded row', match: ['g'], run: (s) => s.gridTop() },
      { keys: 'g/G', hint: 'top/end', desc: 'Jump to the first / last loaded row', match: ['G'], run: (s) => s.gridBottom() },
      { keys: '0/$', hint: 'col ends', desc: 'Jump to the first / last column', match: ['0'], run: (s) => s.gridFirstCol() },
      { keys: '0/$', hint: 'col ends', desc: 'Jump to the first / last column', match: ['$'], run: (s) => s.gridLastCol() },
      { keys: '^U/^D', hint: 'half-pg', desc: 'Move the cursor half a page up / down', match: ['^u'], run: (s) => s.gridHalfUp() },
      { keys: '^U/^D', hint: 'half-pg', desc: 'Move the cursor half a page up / down', match: ['^d'], run: (s) => s.gridHalfDown() },
      { keys: 's', hint: 'sort', desc: 'Cycle sort on the column', match: ['s'], primary: true, run: (s) => { if (s.surface === 'browse') void s.applySort(); } },
      { keys: '/', hint: 'filter', desc: 'Filter the column by a substring', match: ['/'], primary: true, run: (s) => { if (s.surface === 'browse') s.beginFilter(); } },
      { keys: 'esc', hint: 'undo filter', footer: 'esc restore filter', desc: 'Restore the view and focused cell from before the latest filter', match: ['escape'], enabled: (f) => f.filterReturnAvailable, primary: true, run: (s) => void s.restoreFilter() },
      // Editing lives in the cell inspector (ADR 0011): ⏎ to inspect, then `e`.
      // No `e` here — a single entry (view → edit) keeps esc a clean pop back.
      { keys: 'i', hint: 'quick add', desc: 'Quick-add one row without AI', match: ['i'], enabled: (f) => f.insertAvailable, primary: true, run: (s) => s.beginInsert() },
      { keys: 'd', hint: 'del', desc: 'Delete the row under the cursor', match: ['d'], run: (s) => { if (s.surface === 'browse') s.beginDelete(); } },
      { keys: 'X', hint: 'export', desc: 'Export to CSV — the whole browsed table (filtered/sorted), or the query result', match: ['X'], primary: true, run: (s) => s.exportGrid() },
      { keys: 'r', hint: 'refresh', desc: 'Re-fetch the current view — same page/sort/filter, or re-run the query', match: ['r'], run: (s) => void (s.surface === 'browse' ? s.refreshBrowse() : s.refreshQuery()) },
      { keys: 'n', hint: 'page+', desc: 'Next page (browsed table)', match: ['n'], run: (s) => { if (s.surface === 'browse') void s.pageNext(); } },
      { keys: 'p', hint: 'page-', desc: 'Previous page (browsed table)', match: ['p'], run: (s) => { if (s.surface === 'browse') void s.pagePrev(); } },
      { keys: 'D', hint: 'data/ddl', desc: 'Toggle the Data / DDL tab', match: ['D'], run: (s) => { if (s.surface === 'browse') s.toggleMainTab(); } },
    ],
  },
  ddl: {
    title: 'Structure',
    bindings: [
      { keys: '↑/↓ k/j', hint: 'scroll', desc: 'Scroll the structure / DDL', match: ['up', 'k'], run: (s) => s.scrollStructure(-1) },
      { keys: '↑/↓ k/j', hint: 'scroll', desc: 'Scroll the structure / DDL', match: ['down', 'j'], run: (s) => s.scrollStructure(1) },
      { keys: 'g/G', hint: 'top/end', desc: 'Jump to the first / last line', match: ['g'], run: (s) => s.scrollStructure(-Number.MAX_SAFE_INTEGER) },
      { keys: 'g/G', hint: 'top/end', desc: 'Jump to the first / last line', match: ['G'], run: (s) => s.scrollStructure(Number.MAX_SAFE_INTEGER) },
      { keys: 'D', hint: 'data/ddl', desc: 'Toggle the Data / DDL tab', match: ['D'], primary: true, run: (s) => s.toggleMainTab() },
    ],
  },
  editor: {
    title: 'SQL editor',
    bindings: [
      // ⏎ / ⇧⏎ are owned by the native <textarea> (Enter→submitEditor,
      // Shift+Enter→newline; ADR 0010), so the keyboard dispatcher has no match.
      // The Enter row keeps its command for F1 instead of duplicating semantics.
      { keys: '⏎', hint: 'accept/run', desc: 'Accept the selected completion; otherwise run the query', primary: true, run: (s) => s.submitEditor() },
      { keys: '⇧⏎', hint: 'newline', desc: 'Insert a newline — compose multi-line SQL' },
      { keys: 'tab', hint: 'candidate+', desc: 'Select the next completion; without candidates, move pane', match: ['tab'], consume: true, primary: true, run: (s) => (s.completionsOn && s.completions.length > 0 ? s.moveCompletion(1) : s.cycleFocus()) },
      { keys: '⇧tab', hint: 'candidate-', desc: 'Select the previous completion; without candidates, move pane', match: ['⇧tab'], consume: true, primary: true, run: (s) => (s.completionsOn && s.completions.length > 0 ? s.moveCompletion(-1) : s.cycleFocus()) },
      { keys: '^P/^N', hint: 'history', desc: 'Previous / next history entry', match: ['^p'], run: (s) => s.historyPrev() },
      { keys: '^P/^N', hint: 'history', desc: 'Previous / next history entry', match: ['^n'], run: (s) => s.historyNext() },
      { keys: '^T', hint: 'compl', desc: 'Toggle schema completion on/off', match: ['^t'], run: (s) => s.toggleCompletions() },
      { keys: '^G', hint: 'ask AI', desc: 'Generate SQL from natural language', match: ['^g'], enabled: (f) => f.nlAvailable, run: (s) => s.beginNl() },
      REPAIR_FAILED_QUERY,
      // ^C is intercepted ahead of the context loop (dispatchKey) — doc-only here.
      { keys: '^C', hint: 'clear', desc: 'Clear the editor draft' },
      { keys: '^O', hint: 'hide', desc: 'Collapse the editor to its one-line echo bar (draft kept)', match: ['^o'], run: (s) => s.toggleEditorExpanded() },
      { keys: 'esc', hint: 'dismiss/grid', desc: 'Dismiss visible completions; otherwise focus the results grid', match: ['escape'], consume: true, primary: true, run: (s) => (s.completionsOn && s.completions.length > 0 ? s.dismissCompletions() : s.focusPane('grid')) },
    ],
  },
  filter: {
    title: 'Filter',
    bindings: [
      // ⏎ is owned by the native <input> (onSubmit) — documentation-only here.
      { keys: '⏎', hint: 'apply', desc: 'Apply the filter (empty clears it)' },
      { keys: 'esc', hint: 'cancel', footer: 'esc cancel filter', desc: 'Cancel', match: ['escape'], run: (s) => s.cancelFilter() },
    ],
  },
  treeFilter: {
    title: 'Filter tree',
    bindings: [
      // ⏎ is owned by the sidebar's native <input> (onSubmit) — doc-only here.
      { keys: '⏎', hint: 'apply', desc: 'Keep the filter and return to the tree' },
      { keys: 'esc', hint: 'clear', footer: 'esc clear filter', desc: 'Clear the filter', match: ['escape'], run: (s) => s.clearTreeFilter() },
    ],
  },
  confirm: {
    title: 'Confirm',
    bindings: [
      { keys: 'y', hint: 'apply', desc: 'Apply the pending write', match: ['y', 'Y'], primary: true, run: (s) => void s.confirmPending() },
      { keys: 'n', hint: 'cancel', footer: 'n/esc cancel', desc: 'Cancel', match: ['n', 'N', 'escape'], primary: true, run: (s) => s.cancelPending() },
      { keys: 'j/k ↑/↓', hint: 'scroll', desc: 'Scroll the statement and details', match: ['down', 'j'], run: (s) => s.scrollDialog(1) },
      { keys: 'j/k ↑/↓', hint: 'scroll', desc: 'Scroll the statement and details', match: ['up', 'k'], run: (s) => s.scrollDialog(-1) },
      // Export confirms only: cycle CSV/JSON/SQL. A no-op on other confirms.
      { keys: 'f', hint: 'format', desc: 'Cycle export format (CSV / JSON / SQL)', match: ['f'], primary: true, run: (s) => s.cycleExportFormat() },
    ],
  },
  rowInsert: {
    title: 'Quick Add',
    bindings: [
      { keys: '↑/⇧tab', hint: 'field-', desc: 'Move to the previous field', match: ['up', '⇧tab'], consume: true, run: (s) => s.moveInsertField(-1) },
      { keys: '↓/tab', hint: 'field+', desc: 'Move to the next field', match: ['down', 'tab'], consume: true, run: (s) => s.moveInsertField(1) },
      { keys: '^D', hint: 'omit', desc: 'Omit the field from the INSERT', match: ['^d'], consume: true, run: (s) => s.setInsertFieldKind('omit') },
      { keys: '^N', hint: 'null', desc: 'Insert an explicit NULL for the field', match: ['^n'], consume: true, run: (s) => s.setInsertFieldKind('null') },
      { keys: '^E', hint: 'empty', desc: 'Insert an explicit empty string for the field', match: ['^e'], consume: true, run: (s) => s.setInsertFieldKind('value') },
      { keys: '^Space', hint: 'choice', desc: 'Cycle a boolean or enum value', match: ['^space'], consume: true, run: (s) => s.cycleInsertChoice() },
      { keys: '⏎', hint: 'choose/review', desc: 'Choose a parent row for a reference, a declared enum value, or review the exact INSERT', match: ['return'], consume: true, primary: true, run: (s) => void s.activateInsertField() },
      { keys: 'esc', hint: 'cancel', footer: 'esc cancel insert', desc: 'Discard the insert draft', match: ['escape'], consume: true, primary: true, run: (s) => s.cancelInsert() },
    ],
  },
  enumPick: {
    title: 'Choose enum value',
    // The filter input is always focused here: ONLY named keys are bound — a
    // letter binding would swallow that letter from the filter, so `j`/`k`
    // deliberately stay literal (cf. referenceSearch).
    bindings: [
      { keys: '↑/↓', hint: 'value', desc: 'Move between matching values', match: ['up'], consume: true, run: (s) => s.moveEnumPicker(-1) },
      { keys: '↑/↓', hint: 'value', desc: 'Move between matching values', match: ['down'], consume: true, run: (s) => s.moveEnumPicker(1) },
      { keys: '⏎', hint: 'choose', desc: 'Use the highlighted value and return to the fields', match: ['return'], consume: true, primary: true, run: (s) => s.applyEnumPick() },
      { keys: 'esc', hint: 'back', footer: 'esc back to fields', desc: 'Keep the previous value and return to the fields', match: ['escape'], consume: true, primary: true, run: (s) => s.cancelEnumPicker() },
    ],
  },
  referencePicker: {
    title: 'Choose parent row',
    bindings: [
      { keys: '↑/↓ k/j', hint: 'row', desc: 'Move between parent rows', match: ['up', 'k'], consume: true, run: (s) => s.moveReferencePicker(-1) },
      { keys: '↑/↓ k/j', hint: 'row', desc: 'Move between parent rows', match: ['down', 'j'], consume: true, run: (s) => s.moveReferencePicker(1) },
      { keys: '⏎', hint: 'choose', desc: 'Use this parent row and bind its declared key', match: ['return'], consume: true, primary: true, run: (s) => void s.chooseReference() },
      { keys: '/', hint: 'search', desc: 'Search parent rows by their display field', match: ['/'], consume: true, primary: true, run: (s) => s.beginReferenceSearch() },
      { keys: 'n/p', hint: 'page', desc: 'Load the next / previous parent-row page', match: ['n'], run: (s) => s.pageReferencePicker(1) },
      { keys: 'n/p', hint: 'page', desc: 'Load the next / previous parent-row page', match: ['p'], run: (s) => s.pageReferencePicker(-1) },
      { keys: '^N', hint: 'null', desc: 'Clear this nullable relation to NULL', match: ['^n'], consume: true, enabled: (f) => f.referenceClearAvailable, primary: true, run: (s) => void s.clearReferencePicker() },
      { keys: 'esc', hint: 'back', footer: 'esc back to fields', desc: 'Return to the insert fields', match: ['escape'], consume: true, primary: true, run: (s) => s.cancelReferencePicker() },
    ],
  },
  referenceSearch: {
    title: 'Search parent rows',
    bindings: [
      { keys: '⏎', hint: 'apply', desc: 'Apply the search and return to the parent rows' },
      { keys: 'esc', hint: 'cancel', footer: 'esc cancel search', desc: 'Keep the previous search and return to the parent rows', match: ['escape'], consume: true, run: (s) => s.cancelReferencePicker() },
    ],
  },
  connform: {
    title: 'New connection',
    bindings: [
      { keys: '↑/↓', hint: 'field', desc: 'Move between the driver and fields', match: ['up', '⇧tab'], consume: true, run: (s) => s.connFormMove(-1) },
      { keys: '↑/↓', hint: 'field', desc: 'Move between the driver and fields', match: ['down', 'tab'], consume: true, run: (s) => s.connFormMove(1) },
      { keys: '←/→', hint: 'cycle', desc: 'Cycle the driver / focused button (on that row)', match: ['left'], run: (s) => s.connFormCycle(-1) },
      { keys: '←/→', hint: 'cycle', desc: 'Cycle the driver / focused button (on that row)', match: ['right'], run: (s) => s.connFormCycle(1) },
      { keys: '^R', hint: 'reveal', desc: 'Show/hide the password', match: ['^r'], run: (s) => s.connFormToggleReveal() },
      { keys: '^Y', hint: 'copy URL', desc: 'Copy the connection URL including the password', match: ['^y'], consume: true, run: (s, env) => s.connFormCopyUrl(env.copy) },
      { keys: '^T', hint: 'test', desc: 'Test the connection without saving', match: ['^t'], run: (s) => void s.connFormTest() },
      { keys: '⏎', hint: 'save', desc: 'Save — or press the focused button', match: ['return'], run: (s) => void s.connFormSubmit() },
      { keys: 'esc', hint: 'cancel', footer: 'esc close form', desc: 'Cancel', match: ['escape'], run: (s) => s.connFormCancel() },
    ],
    text: {
      onInsert: (s, text) => s.connFormInsert(text),
      onErase: (s) => s.connFormBackspace(),
    },
  },
  record: {
    title: 'Record inspector',
    bindings: [
      { keys: 'j/k ↑/↓', hint: 'scroll', desc: 'Scroll the expanded record', match: ['down', 'j'], run: (s) => s.scrollInspector(1) },
      { keys: 'j/k ↑/↓', hint: 'scroll', desc: 'Scroll the expanded record', match: ['up', 'k'], run: (s) => s.scrollInspector(-1) },
      { keys: 'g/G', hint: 'top/end', desc: 'Jump to the top / bottom of the record', match: ['g'], run: (s) => s.scrollInspector(-Number.MAX_SAFE_INTEGER) },
      { keys: 'g/G', hint: 'top/end', desc: 'Jump to the top / bottom of the record', match: ['G'], run: (s) => s.scrollInspector(Number.MAX_SAFE_INTEGER) },
      {
        keys: 'y',
        hint: 'copy row',
        desc: 'Copy the full resolved record as JSON',
        match: ['y'],
        enabled: (f) => f.inspectorCopyAvailable,
        run: (s, env) => {
          if (s.inspector?.kind !== 'record') return;
          env.copy(formatRecordJson(s.inspector.columns, s.inspector.row));
        },
      },
      { keys: 'q/esc/⏎', hint: 'close', footer: 'esc close record', desc: 'Close the record inspector', match: ['q', 'escape', 'return'], run: (s) => s.closeInspector() },
    ],
  },
  valueLoad: {
    title: 'Read value',
    bindings: [
      { keys: 'j/k ↑/↓', hint: 'scroll', desc: 'Scroll the value read status', match: ['down', 'j'], run: (s) => s.scrollInspector(1) },
      { keys: 'j/k ↑/↓', hint: 'scroll', desc: 'Scroll the value read status', match: ['up', 'k'], run: (s) => s.scrollInspector(-1) },
      { keys: 'q/esc/⏎', hint: 'close', footer: 'esc close inspector', desc: 'Close the inspector', match: ['q', 'escape', 'return'], run: (s) => s.closeInspector() },
    ],
  },
  cell: {
    title: 'Cell inspector',
    bindings: [
      { keys: 'j/k ↑/↓', hint: 'scroll', desc: 'Scroll the value', match: ['down', 'j'], run: (s) => s.scrollInspector(1) },
      { keys: 'j/k ↑/↓', hint: 'scroll', desc: 'Scroll the value', match: ['up', 'k'], run: (s) => s.scrollInspector(-1) },
      { keys: 'g/G', hint: 'top/end', desc: 'Jump to the first / last line', match: ['g'], run: (s) => s.scrollInspector(-Number.MAX_SAFE_INTEGER) },
      { keys: 'g/G', hint: 'top/end', desc: 'Jump to the first / last line', match: ['G'], run: (s) => s.scrollInspector(Number.MAX_SAFE_INTEGER) },
      { keys: 'e', hint: 'edit', desc: 'Edit this cell in place', match: ['e'], enabled: (f) => f.cellEditAvailable, run: (s) => s.beginEdit() },
      {
        keys: 'y', hint: 'copy', desc: 'Copy the full value to the clipboard', match: ['y'],
        enabled: (f) => f.inspectorCopyAvailable,
        run: (s, env) => {
          const inspector = s.inspector;
          if (inspector?.kind !== 'cell' || inspector.mode !== 'view') return;
          env.copy(inspector.readOnly && typeof inspector.value === 'string'
            ? inspector.value
            : formatCellValue(inspector.value).lines.join('\n'));
        },
      },
      { keys: 'q/esc/⏎', hint: 'close', footer: 'esc close cell', desc: 'Close the inspector', match: ['q', 'escape', 'return'], run: (s) => s.closeInspector() },
    ],
  },
  cellEdit: {
    title: 'Edit cell',
    bindings: [
      // ^S and ⏎ are owned by the native <textarea> (^S submits → stage the update,
      // ⏎ inserts a newline; ADR 0011) — documentation-only rows.
      { keys: '^S', hint: 'save', desc: 'Save the change (stages an update confirm)' },
      { keys: '⏎', hint: 'newline', desc: 'Insert a newline — edit multi-line values' },
      { keys: '^N', hint: 'null', desc: 'Replace the value with database NULL', enabled: (f) => f.cellNullAvailable },
      { keys: '^E', hint: 'empty', desc: 'Replace the value with an empty string', enabled: (f) => f.cellEmptyAvailable },
      { keys: 'esc', hint: 'view', footer: 'esc discard edit', desc: 'Discard the edit — back to the value view', match: ['escape'], run: (s) => s.cancelEdit() },
    ],
  },
  cellChoice: {
    title: 'Choose cell value',
    // A focused filter input owns printable characters; only named keys move
    // or accept the closed set, matching the Quick Add enum picker.
    bindings: [
      { keys: '↑/↓', hint: 'value', desc: 'Move between matching values', match: ['up'], consume: true, run: (s) => s.moveCellChoice(-1) },
      { keys: '↑/↓', hint: 'value', desc: 'Move between matching values', match: ['down'], consume: true, run: (s) => s.moveCellChoice(1) },
      { keys: '⏎', hint: 'choose', desc: 'Use the highlighted value and review the exact UPDATE', match: ['return'], consume: true, primary: true, run: (s) => s.applyCellChoice() },
      { keys: 'esc', hint: 'view', footer: 'esc discard edit', desc: 'Keep the original value and return to the inspector', match: ['escape'], consume: true, primary: true, run: (s) => s.cancelEdit() },
    ],
  },
  exporting: {
    title: 'Exporting',
    bindings: [
      { keys: 'esc', hint: 'cancel', footer: 'esc cancel export', desc: 'Cancel the export (discards the partial file)', match: ['escape'], run: (s) => s.cancelExport() },
    ],
  },
  querying: {
    title: 'Running query',
    bindings: [
      { keys: 'esc', hint: 'cancel', footer: 'esc cancel query', desc: 'Cancel the running query', match: ['escape'], run: (s) => s.cancelQuery() },
    ],
  },
  generating: {
    title: 'Ask AI — generating',
    bindings: [
      { keys: 'esc', hint: 'cancel', footer: 'esc cancel AI', desc: 'Cancel SQL generation', match: ['escape'], run: (s) => s.cancelAssistant() },
    ],
  },
  nl: {
    title: 'Ask AI',
    bindings: [
      // Prompt history and ⏎ are owned by the native <input> — documentation-only here.
      { keys: '↑/↓', hint: 'history', desc: 'Recall previous / next submitted prompt' },
      { keys: '⏎', hint: 'generate', desc: 'Generate SQL (always reviewed before running)' },
      { keys: 'esc', hint: 'cancel', footer: 'esc close ask', desc: 'Cancel', match: ['escape'], run: (s) => s.cancelAssistant() },
    ],
  },
};

/** Navigational contexts — the ones that aren't capturing text, so the GLOBAL
 *  keys apply to them (and only them). The single gate shared by the dispatcher
 *  and the footer/help, so what's advertised is exactly what fires. */
const NAV: ReadonlySet<KeyContext> = new Set<KeyContext>(['sidebar', 'grid', 'ddl']);

/** The longest binding description across EVERY context and the globals. The
 *  help overlay derives its fixed panel width from this, so the panel is the
 *  same size wherever `?` is pressed and no description ever clips. */
export const widestHelpDesc: number = Math.max(
  ...Object.values(GROUPS).flatMap((g) => g.bindings.map((b) => b.desc.length)),
  ...GLOBAL.map((b) => b.desc.length),
  ACTION_SEARCH.desc.length,
);

const NAMED: ReadonlySet<string> = new Set([
  'up', 'down', 'left', 'right', 'return', 'escape', 'tab', 'backspace', 'delete', 'f1', 'f12',
]);

const usable = (b: KeyBinding, f: KeyFlags): boolean => !b.enabled || b.enabled(f);

/** Does this key event satisfy one of a binding's match tokens?
 *  Token forms: `^x` = ctrl chord, `⇧name` = shifted named key, a NAMED key,
 *  else a literal glyph. */
const hits = (b: KeyBinding, key: KeyEvent, ch: string | null): boolean =>
  (b.match ?? []).some((t) =>
    t.startsWith('^')
      ? key.ctrl && key.name === t.slice(1)
      : t.startsWith('⇧')
        ? key.shift && !key.ctrl && key.name === t.slice(1)
        : NAMED.has(t)
          ? !key.shift && key.name === t
          : ch === t,
  );

/** The de-duplicated bindings to *show* for a context (the table repeats a row
 *  per match alternative, e.g. up and k; the display only wants it once). */
const shown = (context: KeyContext, flags: KeyFlags): KeyBinding[] => {
  const seen = new Set<string>();
  return GROUPS[context].bindings.filter((b) => {
    if (!usable(b, flags) || seen.has(b.hint)) return false;
    seen.add(b.hint);
    return true;
  });
};

/** Exits pinned to the end of every navigational footer, in a fixed order: the
 *  always-there way out (quit) and into the full reference (help). */
const FOOTER_EXITS: readonly string[] = ['quit', 'help'];

const footerOf = (binding: KeyBinding): string =>
  binding.footer ?? `${binding.keys} ${binding.hint}`;

/**
 * Compact one-line footer for the active context: the curated *primary* bindings
 * (the common few), or ALL of them when a context declares no primaries (keeps
 * the short contexts — filter/cell/exporting — unchanged). Nav contexts append
 * the quit/help exits. The full list always lives in the `?` overlay, and the
 * status bar clips from the right after keeping any leading status action.
 */
export const footerHints = (context: KeyContext, flags: KeyFlags): string => {
  const nav = NAV.has(context);
  const details = nav && usable(ERROR_DETAILS, flags) ? [ERROR_DETAILS] : [];
  const candidates = [
    ...details,
    ...shown(context, flags),
    ...(nav
      ? GLOBAL.filter((b) => b !== ERROR_DETAILS && usable(b, flags))
      : []),
  ];
  const primaries = candidates.filter((b) => b.primary);
  const pick = primaries.length > 0 ? primaries : candidates;
  const hints = pick.map(footerOf);
  if (nav) {
    for (const hint of FOOTER_EXITS) {
      const b = GLOBAL.find((g) => g.hint === hint && usable(g, flags));
      if (b) {
        const s = footerOf(b);
        if (!hints.includes(s)) hints.push(s);
      }
    }
  }
  hints.push(footerOf(ACTION_SEARCH));
  return hints.join(' · ');
};

/** The groups the `?` overlay shows for the active context (local + global). */
export const helpGroups = (context: KeyContext, flags: KeyFlags): KeyGroup[] => {
  const groups: KeyGroup[] = [{ title: GROUPS[context].title, bindings: shown(context, flags) }];
  if (NAV.has(context)) {
    groups.push({ title: 'Global', bindings: GLOBAL.filter((b) => usable(b, flags)) });
  }
  groups.push({ title: 'System', bindings: [ACTION_SEARCH] });
  return groups;
};

export interface ActionEntry {
  readonly id: string;
  readonly scope: string;
  readonly keys: string;
  readonly label: string;
  readonly desc: string;
  readonly run: NonNullable<KeyBinding['run']>;
}

type RunnableBinding = KeyBinding & { readonly run: NonNullable<KeyBinding['run']> };

/** A paired gesture row (up/down, previous/next, scroll both ways) has no single
 *  honest action to run from a palette selection. Keep those in keyboard help,
 *  but exclude both halves from F1 instead of silently running the first one. */
const unambiguousActions = (
  bindings: readonly KeyBinding[],
  flags: KeyFlags,
): readonly RunnableBinding[] => {
  const runnable = bindings.filter(
    (binding): binding is RunnableBinding =>
      Boolean(binding.run) && usable(binding, flags),
  );
  const counts = new Map<string, number>();
  for (const binding of runnable) {
    const identity = `${binding.hint}:${binding.desc}`;
    counts.set(identity, (counts.get(identity) ?? 0) + 1);
  }
  return runnable.filter(
    (binding) => counts.get(`${binding.hint}:${binding.desc}`) === 1,
  );
};

/** Runnable commands for F1 search. Local and global actions both come from the
 *  keymap rows above. Paired directional gestures stay in keyboard help because
 *  a single palette row cannot represent which half to run. Text-capturing
 *  contexts suppress global KEYS, not explicit palette execution. */
export const actionEntries = (
  context: KeyContext,
  flags: KeyFlags,
  query: string,
): readonly ActionEntry[] => {
  const local = unambiguousActions(GROUPS[context].bindings, flags).map((binding) => ({
    scope: GROUPS[context].title,
    binding,
  }));
  const global = unambiguousActions(GLOBAL, flags).map((binding) => ({
    scope: 'Global',
    binding,
  }));
  const seen = new Set<string>();
  const entries: ActionEntry[] = [];
  for (const { scope, binding } of [...local, ...global]) {
    const id = `${binding.hint}:${binding.desc}`;
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push({
      id,
      scope,
      keys: binding.keys,
      label: binding.hint,
      desc: binding.desc,
      run: binding.run,
    });
  }
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return entries;
  return entries.filter((entry) => {
    const haystack = `${entry.keys} ${entry.label} ${entry.desc} ${entry.scope}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
};

/**
 * Route one key press to its action. The single dispatcher the App's keyboard
 * handler delegates to. Precedence: ⌃C always quits; an open help overlay and an
 * cancellable work uses its own context; then the active context's documented bindings,
 * the global keys (navigational contexts only), and finally free-text entry.
 */
export const dispatchKey = (s: AppState, key: KeyEvent, env: DispatchEnv): void => {
  if (key.ctrl && key.name === 'c') {
    // In the SQL editor ^C clears a non-empty draft (shell-like); on an already
    // empty editor — or in any other context — it quits.
    if (!s.helpOpen && deriveContext(s) === 'editor' && s.queryText !== '') {
      return s.setQuery('');
    }
    return env.quit();
  }

  const ch = printableChar(key);
  const flags = deriveKeyFlags(s);
  const context = deriveContext(s);

  if (key.name === 'f1') {
    key.preventDefault();
    if (s.actionPalette) s.closeActions();
    else s.openActions();
    return;
  }

  if (s.actionPalette) {
    key.preventDefault();
    const entries = actionEntries(context, flags, s.actionPalette.query);
    if (key.name === 'escape') s.closeActions();
    else if (key.name === 'up' || (key.name === 'tab' && key.shift)) {
      s.moveAction(-1, entries.length);
    } else if (key.name === 'down' || key.name === 'tab') s.moveAction(1, entries.length);
    else if (key.name === 'backspace' || key.name === 'delete') {
      s.setActionQuery(s.actionPalette.query.slice(0, -1));
    } else if (key.name === 'return') {
      const selected = entries[s.actionPalette.index];
      s.closeActions();
      selected?.run(s, env);
    } else if (ch !== null && !key.ctrl && !key.meta) {
      s.setActionQuery(s.actionPalette.query + ch);
    }
    return;
  }

  // The error dialog (auto-popped on failure) swallows input until dismissed —
  // but only while it is the layer actually on screen: a staged confirm and the
  // connection form render above it, and they must keep their keys.
  if (errorDialogShowing(s)) {
    if (key.name === 'escape' || key.name === 'return') s.setErrorDetails(false);
    else if (key.name === 'down' || ch === 'j') s.scrollDialog(1);
    else if (key.name === 'up' || ch === 'k') s.scrollDialog(-1);
    return;
  }

  // The help overlay floats over any context and swallows input until
  // dismissed; j/k (and ^d/^u) scroll it when the list outgrows the panel.
  if (s.helpOpen) {
    if (ch === '?' || key.name === 'escape') s.toggleHelp();
    else if (key.ctrl && key.name === 'd') s.scrollHelp(10);
    else if (key.ctrl && key.name === 'u') s.scrollHelp(-10);
    else if (key.name === 'down' || ch === 'j') s.scrollHelp(1);
    else if (key.name === 'up' || ch === 'k') s.scrollHelp(-1);
    return;
  }
  const group = GROUPS[context];
  if (context === 'valueLoad') key.preventDefault();

  for (const b of group.bindings) {
    if (b.run && usable(b, flags) && hits(b, key, ch)) {
      if (b.consume) key.preventDefault();
      return b.run(s, env);
    }
  }
  if (NAV.has(context)) {
    for (const b of GLOBAL) {
      if (b.run && usable(b, flags) && hits(b, key, ch)) return b.run(s, env);
    }
  }
  // The native <input>s own their own editing; the only text the dispatcher
  // still routes is the connection form's masked secret field (no input there).
  if (group.text) {
    if (key.name === 'backspace' || key.name === 'delete') group.text.onErase(s);
    else if (ch !== null) group.text.onInsert(s, ch);
  }
};

/** Route bracketed paste to the one editable field without a native input.
 * Native inputs keep their own paste handling; consuming only the focused
 * secret field prevents this global handler from duplicating their insertion. */
export const dispatchPaste = (s: AppState, event: PasteEvent): void => {
  if (s.actionPalette || s.helpOpen || deriveContext(s) !== 'connform') return;
  const form = s.connForm;
  if (!form?.fields[form.index]?.secret) return;
  const text = stripAnsiSequences(decodePasteBytes(event.bytes)).replace(/[\n\r]/g, '');
  if (!text) return;
  event.preventDefault();
  s.connFormInsert(text);
};
