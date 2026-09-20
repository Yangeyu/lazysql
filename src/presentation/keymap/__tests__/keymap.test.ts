import { test, expect, mock } from 'bun:test';
import { actionEntries, deriveContext, footerHints, helpGroups, dispatchKey } from '../keymap.ts';
import type { ContextInput, KeyFlags } from '../keymap.ts';
import type { AppState } from '../../app/store.ts';

const base: ContextInput = {
  inspector: null,
  mode: 'normal',
  focus: 'grid',
  surface: 'browse',
  mainTab: 'data',
};

const keyFlags = (over: Partial<KeyFlags> = {}): KeyFlags => ({
  queryable: true,
  nlAvailable: true,
  insertAvailable: false,
  errorAvailable: false,
  filterReturnAvailable: false,
  repairAvailable: false,
  cellEditAvailable: true,
  inspectorCopyAvailable: true,
  cellNullAvailable: false,
  cellEmptyAvailable: false,
  referenceClearAvailable: false,
  ...over,
});

test('deriveContext follows a strict precedence: cell inspector wins over input modes', () => {
  expect(deriveContext({ ...base, inspector: { kind: 'cell', mode: 'view' }, mode: 'filter' })).toBe('cell');
});

test('the cell inspector splits view from edit by its own mode', () => {
  expect(deriveContext({ ...base, inspector: { kind: 'cell', mode: 'view' } })).toBe('cell');
  expect(deriveContext({ ...base, inspector: { kind: 'cell', mode: 'edit' } })).toBe('cellEdit');
  expect(
    deriveContext({ ...base, inspector: { kind: 'cell', mode: 'edit', editor: { kind: 'choice' } } }),
  ).toBe('cellChoice');
});

test('the record inspector owns a distinct read-only context', () => {
  expect(deriveContext({ ...base, inspector: { kind: 'record' } })).toBe('record');
});

test('deriveContext ranks the input modes above pane focus', () => {
  expect(deriveContext({ ...base, mode: 'connform' })).toBe('connform');
  expect(deriveContext({ ...base, mode: 'filter' })).toBe('filter');
  expect(deriveContext({ ...base, mode: 'confirm' })).toBe('confirm');
  expect(deriveContext({ ...base, mode: 'rowInsert' })).toBe('rowInsert');
  expect(deriveContext({ ...base, mode: 'nl', focus: 'editor' })).toBe('nl');
  expect(deriveContext({ ...base, mode: 'generating', focus: 'editor' })).toBe('generating');
  expect(deriveContext({ ...base, mode: 'querying', focus: 'editor' })).toBe('querying');
});

test('the shared reference selector owns keys for both list and search phases', () => {
  expect(deriveContext({ ...base, referencePicker: { phase: 'list' } })).toBe('referencePicker');
  expect(deriveContext({ ...base, referencePicker: { phase: 'search' } })).toBe('referenceSearch');
});

test('an open enum picker ranks above the row-insert form it grew out of', () => {
  const picker = { fieldIndex: 0, query: '', index: 0 };
  expect(deriveContext({ ...base, mode: 'rowInsert', rowInsert: { picker } })).toBe('enumPick');
  expect(deriveContext({ ...base, mode: 'rowInsert' })).toBe('rowInsert');
});

test('deriveContext falls back to plain pane focus', () => {
  expect(deriveContext({ ...base, focus: 'editor' })).toBe('editor');
  expect(deriveContext({ ...base, focus: 'sidebar' })).toBe('sidebar');
  expect(deriveContext({ ...base, focus: 'grid' })).toBe('grid');
});

test('footerHints and helpGroups read the same registry for a context', () => {
  const flags = keyFlags();
  expect(footerHints('grid', flags)).toContain('sort');
  expect(footerHints('grid', flags)).toContain('ask AI');
  expect(footerHints('grid', flags)).toContain('export'); // X export the view (ADR 0012)
  expect(footerHints('sidebar', flags)).toContain('export'); // X export the selected table
  expect(helpGroups('grid', flags)[0]?.title).toBe('Data grid');
  expect(footerHints('grid', flags)).not.toContain('^F fix');
  expect(footerHints('grid', { ...flags, repairAvailable: true })).toContain('^F fix');
});

test('footerHints curates to the primary actions; the ? panel keeps the full list', () => {
  const flags = keyFlags();
  // Movement (hint 'row') is muscle memory — omitted from the curated footer…
  expect(footerHints('grid', flags)).not.toContain('row');
  // …but the `?` overlay still lists it, deduped (up AND k → one 'row' entry).
  const gridGroup = helpGroups('grid', flags)[0];
  expect(gridGroup?.bindings.filter((b) => b.hint === 'row').length).toBe(1);
  // Non-primary tree actions (refresh/remove) drop out of the footer too.
  expect(footerHints('sidebar', flags)).not.toContain('refresh');
  expect(footerHints('sidebar', flags)).toContain('mark'); // …but the new export flow stays
  // The editor captures text, so q/`/: are NOT advertised (they're literal there).
  expect(footerHints('editor', flags)).not.toContain('quit');
});

test('the record inspector advertises whole-row copy from the keymap registry', () => {
  const flags = keyFlags();

  expect(footerHints('record', flags)).toContain('y copy row');
  expect(helpGroups('record', flags)[0]?.bindings).toContainEqual(
    expect.objectContaining({ keys: 'y', hint: 'copy row' }),
  );
});

test('footerHints pins q quit · ? help · F1 actions at the end of a nav context', () => {
  const flags = keyFlags();
  const bar = footerHints('sidebar', flags);
  expect(bar).toContain('quit');
  expect(bar).toContain('help');
  expect(bar.trimEnd().endsWith('? help · F1 actions')).toBe(true);
  // A short, no-primary context falls back to showing its own keys (unchanged).
  expect(footerHints('exporting', flags)).toContain('cancel');
  expect(footerHints('generating', flags)).toContain('cancel');
  expect(footerHints('nl', flags)).toContain('history');
});

test('footerHints leads with the action that reopens dismissed error details', () => {
  const flags = keyFlags({ errorAvailable: true });
  expect(footerHints('grid', flags).startsWith('! details')).toBe(true);
  expect(helpGroups('grid', flags)[1]?.bindings.some((b) => b.hint === 'details')).toBe(true);
});

// ── dispatchKey: behaviour now comes from the same table ──

const key = (over: Record<string, unknown> = {}) =>
  ({ name: '', ctrl: false, shift: false, meta: false, option: false, sequence: '', preventDefault: mock(() => {}), ...over }) as never;

const stub = (over: Partial<AppState> = {}): AppState =>
  ({
    helpOpen: false,
    actionPalette: null,
    queryable: true,
    nlAvailable: true,
    insertable: false,
    current: null,
    error: null,
    errorDismissed: null,
    inspector: null,
    mode: 'normal',
    focus: 'grid',
    surface: 'browse',
    mainTab: 'data',
    filterReturnPoint: null,
    completions: [],
    queryText: '',
    queryFailure: null,
    gridDown: mock(() => {}),
    scrollStructure: mock(() => {}),
    toggleMainTab: mock(() => {}),
    focusPane: mock(() => {}),
    setQuery: mock(() => {}),
    openActions: mock(() => {}),
    closeActions: mock(() => {}),
    setActionQuery: mock(() => {}),
    moveAction: mock(() => {}),
    scrollDialog: mock(() => {}),
    openRecord: mock(() => {}),
    ...over,
  }) as unknown as AppState;

const env = () => ({ quit: mock(() => {}), copy: mock(() => {}), toggleConsole: mock(() => {}) });

test('dispatchKey: ⌃C quits from any context but the editor', () => {
  const e = env();
  dispatchKey(stub({ focus: 'grid' }), key({ name: 'c', ctrl: true }), e);
  expect(e.quit).toHaveBeenCalledTimes(1);
});

test('dispatchKey: ⌃C clears a non-empty editor draft instead of quitting', () => {
  const s = stub({ focus: 'editor', queryText: 'SELECT 1' });
  const e = env();
  dispatchKey(s, key({ name: 'c', ctrl: true }), e);
  expect(e.quit).not.toHaveBeenCalled();
  expect(s.setQuery).toHaveBeenCalledWith('');
});

test('dispatchKey: ⌃C on an already-empty editor quits', () => {
  const s = stub({ focus: 'editor', queryText: '' });
  const e = env();
  dispatchKey(s, key({ name: 'c', ctrl: true }), e);
  expect(s.setQuery).not.toHaveBeenCalled();
  expect(e.quit).toHaveBeenCalledTimes(1);
});

test('dispatchKey: a grid key runs its bound action', () => {
  const s = stub();
  dispatchKey(s, key({ name: 'j', sequence: 'j' }), env());
  expect(s.gridDown).toHaveBeenCalledTimes(1);
});

test('dispatchKey: insert is gated by the current source and browse object', () => {
  const beginInsert = mock(() => {});
  const disabled = stub({ beginInsert });
  dispatchKey(disabled, key({ name: 'i', sequence: 'i' }), env());
  expect(beginInsert).not.toHaveBeenCalled();

  const enabled = stub({
    insertable: true,
    current: { name: 'items', kind: 'table' },
    beginInsert,
  } as Partial<AppState>);
  dispatchKey(enabled, key({ name: 'i', sequence: 'i' }), env());
  expect(beginInsert).toHaveBeenCalledTimes(1);

  const view = stub({
    insertable: true,
    current: { name: 'items_view', kind: 'view' },
    beginInsert,
  } as Partial<AppState>);
  dispatchKey(view, key({ name: 'i', sequence: 'i' }), env());
  expect(beginInsert).toHaveBeenCalledTimes(1);
});

test('dispatchKey: Quick Add owns field-state chords and escape', () => {
  const setInsertFieldKind = mock((_kind: 'omit' | 'null' | 'value') => {});
  const cycleInsertChoice = mock(() => {});
  const activateInsertField = mock(async () => {});
  const cancelInsert = mock(() => {});
  const s = stub({
    mode: 'rowInsert',
    setInsertFieldKind,
    cycleInsertChoice,
    activateInsertField,
    cancelInsert,
  } as Partial<AppState>);

  dispatchKey(s, key({ name: 'n', ctrl: true }), env());
  dispatchKey(s, key({ name: 'e', ctrl: true }), env());
  dispatchKey(s, key({ name: 'space', ctrl: true }), env());
  dispatchKey(s, key({ name: 'return' }), env());
  dispatchKey(s, key({ name: 'escape' }), env());

  expect(setInsertFieldKind).toHaveBeenNthCalledWith(1, 'null');
  expect(setInsertFieldKind).toHaveBeenNthCalledWith(2, 'value');
  expect(cycleInsertChoice).toHaveBeenCalledTimes(1);
  expect(activateInsertField).toHaveBeenCalledTimes(1);
  expect(cancelInsert).toHaveBeenCalledTimes(1);
});

test('dispatchKey: the parent selector chooses rows and escape returns to its requester', () => {
  const chooseReference = mock(async () => {});
  const cancelReferencePicker = mock(() => {});
  const s = stub({
    referencePicker: {
      phase: 'list',
      request: { onChoose: () => {} },
    } as unknown as AppState['referencePicker'],
    chooseReference,
    cancelReferencePicker,
  } as Partial<AppState>);

  dispatchKey(s, key({ name: 'return' }), env());
  dispatchKey(s, key({ name: 'escape' }), env());

  expect(chooseReference).toHaveBeenCalledTimes(1);
  expect(cancelReferencePicker).toHaveBeenCalledTimes(1);
});

test('dispatchKey: a nullable parent selector clears the whole relation', () => {
  const clearReferencePicker = mock(async () => {});
  const s = stub({
    referencePicker: {
      phase: 'list',
      request: { onChoose: () => {}, onClear: () => {} },
    } as unknown as AppState['referencePicker'],
    clearReferencePicker,
  } as Partial<AppState>);

  dispatchKey(s, key({ name: 'n', ctrl: true }), env());

  expect(clearReferencePicker).toHaveBeenCalledTimes(1);
});

test('dispatchKey: the enum picker moves, chooses, and escapes back to the form', () => {
  const moveEnumPicker = mock((_delta: number) => {});
  const applyEnumPick = mock(() => {});
  const cancelEnumPicker = mock(() => {});
  const s = stub({
    mode: 'rowInsert',
    rowInsert: { picker: { fieldIndex: 0, query: '', index: 0 } } as AppState['rowInsert'],
    moveEnumPicker,
    applyEnumPick,
    cancelEnumPicker,
  } as Partial<AppState>);

  dispatchKey(s, key({ name: 'up' }), env());
  dispatchKey(s, key({ name: 'down' }), env());
  dispatchKey(s, key({ name: 'return' }), env());
  dispatchKey(s, key({ name: 'escape' }), env());

  expect(moveEnumPicker).toHaveBeenNthCalledWith(1, -1);
  expect(moveEnumPicker).toHaveBeenNthCalledWith(2, 1);
  expect(applyEnumPick).toHaveBeenCalledTimes(1);
  expect(cancelEnumPicker).toHaveBeenCalledTimes(1);

  const flags = keyFlags();
  expect(footerHints('enumPick', flags)).toContain('⏎ choose');
});

test('dispatchKey: the cell choice editor moves, chooses, and returns to view', () => {
  const moveCellChoice = mock((_delta: number) => {});
  const applyCellChoice = mock(() => {});
  const cancelEdit = mock(() => {});
  const s = stub({
    inspector: { kind: 'cell', mode: 'edit', editor: { kind: 'choice' } } as AppState['inspector'],
    moveCellChoice,
    applyCellChoice,
    cancelEdit,
  } as Partial<AppState>);

  dispatchKey(s, key({ name: 'up' }), env());
  dispatchKey(s, key({ name: 'down' }), env());
  dispatchKey(s, key({ name: 'return' }), env());
  dispatchKey(s, key({ name: 'escape' }), env());

  expect(moveCellChoice).toHaveBeenNthCalledWith(1, -1);
  expect(moveCellChoice).toHaveBeenNthCalledWith(2, 1);
  expect(applyCellChoice).toHaveBeenCalledTimes(1);
  expect(cancelEdit).toHaveBeenCalledTimes(1);
});

test('dispatchKey: the enum picker keeps letters literal so the filter can type them', () => {
  const moveEnumPicker = mock((_delta: number) => {});
  const s = stub({
    mode: 'rowInsert',
    rowInsert: { picker: { fieldIndex: 0, query: '', index: 0 } } as AppState['rowInsert'],
    moveEnumPicker,
  } as Partial<AppState>);

  dispatchKey(s, key({ name: 'k', sequence: 'k' }), env());
  dispatchKey(s, key({ name: 'j', sequence: 'j' }), env());

  expect(moveEnumPicker).not.toHaveBeenCalled();
});

test('F1 opens action search even while a text context owns ordinary keys', () => {
  const s = stub({ focus: 'editor' });

  dispatchKey(s, key({ name: 'f1' }), env());

  expect(s.openActions).toHaveBeenCalledTimes(1);
});

test('action search is derived from runnable keymap rows and filters all fields', () => {
  const flags = keyFlags();

  expect(actionEntries('grid', flags, 'clipboard').map((entry) => entry.label)).toEqual(['copy']);
  expect(actionEntries('grid', flags, 'switch picker').map((entry) => entry.label)).toEqual(['conn']);
  expect(actionEntries('grid', flags, 'not-a-command')).toEqual([]);
  expect(actionEntries('grid', flags, 'move row')).toEqual([]);
  expect(actionEntries('editor', flags, 'selected completion').map((entry) => entry.label)).toEqual(['accept/run']);
});

test('the action palette owns typing and runs its selected command on enter', () => {
  const closeActions = mock(() => {});
  const setActionQuery = mock(() => {});
  const focusPane = mock(() => {});
  const s = stub({
    actionPalette: { query: 'resu', index: 0 },
    closeActions,
    setActionQuery,
    focusPane,
  } as Partial<AppState>);

  dispatchKey(s, key({ sequence: 'l' }), env());
  expect(setActionQuery).toHaveBeenCalledWith('resul');

  s.actionPalette = { query: 'focus results grid', index: 0 };
  dispatchKey(s, key({ name: 'return' }), env());
  expect(closeActions).toHaveBeenCalledTimes(1);
  expect(focusPane).toHaveBeenCalledWith('grid');
});

test('Shift+Tab moves backward in the action palette', () => {
  const moveAction = mock((_delta: number, _count: number) => {});
  const s = stub({ actionPalette: { query: '', index: 0 }, moveAction } as Partial<AppState>);

  dispatchKey(s, key({ name: 'tab', shift: true }), env());

  expect(moveAction).toHaveBeenCalledWith(
    -1,
    actionEntries('grid', keyFlags(), '').length,
  );
});

test('dispatchKey: 0/$ jump the column cursor to the first / last column', () => {
  const gridFirstCol = mock(() => {});
  const gridLastCol = mock(() => {});
  const e = env();

  const inGrid = stub({ gridFirstCol, gridLastCol } as Partial<AppState>);
  dispatchKey(inGrid, key({ sequence: '0' }), e);
  dispatchKey(inGrid, key({ sequence: '$' }), e);
  expect(gridFirstCol).toHaveBeenCalledTimes(1);
  expect(gridLastCol).toHaveBeenCalledTimes(1);

  const inEditor = stub({ focus: 'editor', gridFirstCol, gridLastCol } as Partial<AppState>);
  dispatchKey(inEditor, key({ sequence: '0' }), e);
  dispatchKey(inEditor, key({ sequence: '$' }), e);
  expect(gridFirstCol).toHaveBeenCalledTimes(1);
  expect(gridLastCol).toHaveBeenCalledTimes(1);
});

test('the column-ends jump carries its own hint, so the ? overlay lists it', () => {
  // `shown()` dedupes by hint: reusing the 'col' of ←/→ h/l would silently drop
  // this row from the footer and the overlay while the key still fired.
  const flags = keyFlags();
  const gridGroup = helpGroups('grid', flags)[0];
  expect(gridGroup?.bindings.filter((b) => b.hint === 'col ends').length).toBe(1);
});

test('dispatchKey: esc in the grid restores the view from before the latest filter', () => {
  const restoreFilter = mock(async () => {});
  const s = stub({
    restoreFilter,
    filterReturnPoint: {
      ref: { name: 'items', kind: 'table' },
      page: { offset: 0, limit: 100 },
      sort: null,
      filter: null,
      gridRow: 1,
      gridCol: 1,
    },
  } as Partial<AppState>);

  dispatchKey(s, key({ name: 'escape' }), env());

  expect(restoreFilter).toHaveBeenCalledTimes(1);
});

test('dispatchKey: esc in the filter input only cancels the draft', () => {
  const cancelFilter = mock(() => {});
  const restoreFilter = mock(async () => {});
  const s = stub({ mode: 'filter', cancelFilter, restoreFilter } as Partial<AppState>);

  dispatchKey(s, key({ name: 'escape' }), env());

  expect(cancelFilter).toHaveBeenCalledTimes(1);
  expect(restoreFilter).not.toHaveBeenCalled();
});

test('dispatchKey: in the editor, glyphs are left to the native input', () => {
  // The SQL <input> owns typing; the dispatcher must not treat : / q as commands
  // (no focusPane, no quit) nor sync the store itself — the input's onInput does.
  const s = stub({ focus: 'editor' });
  const e = env();
  dispatchKey(s, key({ sequence: ':' }), e);
  dispatchKey(s, key({ name: 'q', sequence: 'q' }), e);
  expect(s.focusPane).not.toHaveBeenCalled();
  expect(s.setQuery).not.toHaveBeenCalled();
  expect(e.quit).not.toHaveBeenCalled();
});

test('dispatchKey: Tab/Shift+Tab select completion candidates without accepting', () => {
  const moveCompletion = mock((_delta: number) => {});
  const acceptCompletion = mock(() => {});
  const cycleFocus = mock(() => {});
  const s = stub({
    focus: 'editor',
    completionsOn: true,
    completions: [{ value: 'SELECT', kind: 'keyword' }],
    moveCompletion,
    acceptCompletion,
    cycleFocus,
  } as Partial<AppState>);

  dispatchKey(s, key({ name: 'tab' }), env());
  dispatchKey(s, key({ name: 'tab', shift: true }), env());

  expect(moveCompletion).toHaveBeenNthCalledWith(1, 1);
  expect(moveCompletion).toHaveBeenNthCalledWith(2, -1);
  expect(acceptCompletion).not.toHaveBeenCalled();
  expect(cycleFocus).not.toHaveBeenCalled();
});

test('dispatchKey: Tab falls back to pane navigation without completion candidates', () => {
  const cycleFocus = mock(() => {});
  const s = stub({ focus: 'editor', completionsOn: true, completions: [], cycleFocus } as Partial<AppState>);

  dispatchKey(s, key({ name: 'tab' }), env());

  expect(cycleFocus).toHaveBeenCalledTimes(1);
});

test('dispatchKey: Esc dismisses completions before leaving the editor', () => {
  const focusPane = mock((_target: string) => {});
  const s = stub({
    focus: 'editor',
    completionsOn: true,
    completions: [{ value: 'SELECT', kind: 'keyword' }],
    focusPane,
  } as Partial<AppState>);
  const dismissCompletions = mock(() => {
    s.completions = [];
  });
  s.dismissCompletions = dismissCompletions;

  dispatchKey(s, key({ name: 'escape' }), env());
  expect(dismissCompletions).toHaveBeenCalledTimes(1);
  expect(focusPane).not.toHaveBeenCalled();

  dispatchKey(s, key({ name: 'escape' }), env());
  expect(focusPane).toHaveBeenCalledWith('grid');
});

test('dispatchKey: Tab/Shift+Tab move connection-form focus in both directions', () => {
  const connFormMove = mock((_delta: 1 | -1) => {});
  const s = stub({ mode: 'connform', connFormMove } as Partial<AppState>);

  dispatchKey(s, key({ name: 'tab' }), env());
  dispatchKey(s, key({ name: 'tab', shift: true }), env());

  expect(connFormMove).toHaveBeenNthCalledWith(1, 1);
  expect(connFormMove).toHaveBeenNthCalledWith(2, -1);
});

test('dispatchKey: y in the grid copies the focused cell\'s full formatted value', () => {
  const s = stub({
    surface: 'query',
    result: {
      shape: 'tabular',
      columns: [{ name: 'id' }, { name: 'payload' }],
      rows: [[1, '{"active":true}']],
      truncated: false,
    },
    gridRow: 0,
    gridCol: 1,
  } as Partial<AppState>);
  const e = env();

  dispatchKey(s, key({ name: 'y', sequence: 'y' }), e);

  expect(e.copy).toHaveBeenCalledTimes(1);
  expect(e.copy).toHaveBeenCalledWith('{\n  "active": true\n}');
});

test('dispatchKey: y in an empty grid has nothing to copy', () => {
  const e = env();

  dispatchKey(stub({ result: null }), key({ name: 'y', sequence: 'y' }), e);

  expect(e.copy).not.toHaveBeenCalled();
});

test('dispatchKey: v opens the current record from the grid', () => {
  const openRecord = mock(async () => {});
  const s = stub({ openRecord });

  dispatchKey(s, key({ name: 'v', sequence: 'v' }), env());

  expect(openRecord).toHaveBeenCalledTimes(1);
});

test('dispatchKey: y in the cell inspector copies the full value', () => {
  // The inspector owns input (inspector set → 'cell' context); y yanks the whole
  // formatted value to the injected clipboard, not the truncated on-screen slice.
  const s = stub({ inspector: { kind: 'cell', column: 'name', value: 'gamma', offset: 0, mode: 'view' } } as Partial<AppState>);
  const e = env();
  dispatchKey(s, key({ name: 'y', sequence: 'y' }), e);
  expect(e.copy).toHaveBeenCalledTimes(1);
  expect(e.copy).toHaveBeenCalledWith('gamma');
});

test('dispatchKey: copying an instant keeps the stored value, not its local annotation', () => {
  const e = env();
  const original = '2026-08-27T02:30:00.000Z';
  const s = stub({
    inspector: {
      kind: 'cell',
      column: 'created_at',
      value: original,
      temporalKind: 'instant',
      offset: 0,
      mode: 'view',
    },
  } as Partial<AppState>);

  dispatchKey(s, key({ name: 'y', sequence: 'y' }), e);
  expect(e.copy).toHaveBeenCalledWith(original);
});

test('dispatchKey: y in the record inspector copies lossless JSON with stored values', () => {
  const original = '2026-08-27T02:30:00.000Z';
  const s = stub({
    inspector: {
      kind: 'record',
      columns: [
        { name: 'id', dataType: 'INTEGER' },
        { name: 'label', dataType: 'TEXT' },
        { name: 'label', dataType: 'TEXT' },
        { name: 'occurred_at', dataType: 'TIMESTAMPTZ', temporalKind: 'instant' },
      ],
      row: [1, 'left', 'a,b', original],
      rowNumber: 1,
      offset: 0,
    },
  } as Partial<AppState>);
  const e = env();

  dispatchKey(s, key({ name: 'y', sequence: 'y' }), e);

  const json = JSON.stringify({
    fields: [
      { name: 'id', value: 1 },
      { name: 'label', value: 'left' },
      { name: 'label', value: 'a,b' },
      { name: 'occurred_at', value: original },
    ],
  }, null, 2);
  expect(e.copy).toHaveBeenCalledTimes(1);
  expect(e.copy).toHaveBeenCalledWith(json);
});

test('dispatchKey: uppercase Y stays unbound in the record inspector', () => {
  const s = stub({
    inspector: {
      kind: 'record',
      columns: [{ name: 'id' }],
      row: [1],
      rowNumber: 1,
      offset: 0,
    },
  } as Partial<AppState>);
  const e = env();

  dispatchKey(s, key({ name: 'Y', sequence: 'Y' }), e);

  expect(e.copy).not.toHaveBeenCalled();
});

test('dispatchKey: q closes the cell inspector instead of quitting', () => {
  const closeInspector = mock(() => {});
  const s = stub({
    inspector: { kind: 'cell', column: 'name', value: 'gamma', offset: 0, mode: 'view' },
    closeInspector,
  } as Partial<AppState>);
  const e = env();

  dispatchKey(s, key({ name: 'q', sequence: 'q' }), e);
  expect(closeInspector).toHaveBeenCalledTimes(1);
  expect(e.quit).not.toHaveBeenCalled();
});

test('dispatchKey: g/G jump cell and record inspectors to their bounds', () => {
  const cellScroll = mock((_delta: number) => {});
  const cell = stub({
    inspector: { kind: 'cell', column: 'body', value: 'long', offset: 4, mode: 'view' },
    scrollInspector: cellScroll,
  } as Partial<AppState>);
  dispatchKey(cell, key({ name: 'g', sequence: 'g' }), env());
  dispatchKey(cell, key({ name: 'G', sequence: 'G' }), env());
  expect(cellScroll).toHaveBeenNthCalledWith(1, -Number.MAX_SAFE_INTEGER);
  expect(cellScroll).toHaveBeenNthCalledWith(2, Number.MAX_SAFE_INTEGER);

  const recordScroll = mock((_delta: number) => {});
  const record = stub({
    inspector: {
      kind: 'record',
      columns: [{ name: 'id' }],
      row: [1],
      rowNumber: 1,
      offset: 4,
    },
    scrollInspector: recordScroll,
  } as Partial<AppState>);
  dispatchKey(record, key({ name: 'g', sequence: 'g' }), env());
  dispatchKey(record, key({ name: 'G', sequence: 'G' }), env());
  expect(recordScroll).toHaveBeenNthCalledWith(1, -Number.MAX_SAFE_INTEGER);
  expect(recordScroll).toHaveBeenNthCalledWith(2, Number.MAX_SAFE_INTEGER);
});

test('dispatchKey: the record inspector scrolls and closes without moving the grid', () => {
  const scrollInspector = mock((_delta: number) => {});
  const closeInspector = mock(() => {});
  const s = stub({
    inspector: {
      kind: 'record',
      columns: [{ name: 'id' }],
      row: [1],
      rowNumber: 1,
      offset: 0,
    },
    scrollInspector,
    closeInspector,
  } as Partial<AppState>);

  dispatchKey(s, key({ name: 'j', sequence: 'j' }), env());
  dispatchKey(s, key({ name: 'k', sequence: 'k' }), env());
  dispatchKey(s, key({ name: 'escape' }), env());

  expect(scrollInspector).toHaveBeenNthCalledWith(1, 1);
  expect(scrollInspector).toHaveBeenNthCalledWith(2, -1);
  expect(closeInspector).toHaveBeenCalledTimes(1);
  expect(s.gridDown).not.toHaveBeenCalled();
});

test('dispatchKey: the DDL context scrolls the structure and toggles the tab', () => {
  const s = stub({ mainTab: 'ddl' });
  dispatchKey(s, key({ name: 'j', sequence: 'j' }), env()); // scrolls, not grid nav
  expect(s.gridDown).not.toHaveBeenCalled();
  expect(s.scrollStructure).toHaveBeenCalledWith(1);
  dispatchKey(s, key({ sequence: 'D' }), env());
  expect(s.toggleMainTab).toHaveBeenCalledTimes(1);
});

test('dispatchKey: a fresh error pops its dialog, which swallows input; esc dismisses', () => {
  const setErrorDetails = mock((_show: boolean) => {});
  const s = stub({
    error: { message: 'boom' }, // not dismissed → the dialog is showing
    setErrorDetails,
  } as Partial<AppState>);
  dispatchKey(s, key({ name: 'j', sequence: 'j' }), env()); // swallowed
  expect(s.gridDown).not.toHaveBeenCalled();
  dispatchKey(s, key({ name: 'escape' }), env());
  expect(setErrorDetails).toHaveBeenCalledWith(false);
});

test('dispatchKey: a staged confirm keeps its keys even with an undismissed error behind it', () => {
  // Render precedence puts the confirm ABOVE the error dialog; the dispatcher
  // must agree, or y/n would feed an invisible dialog.
  const confirmPending = mock(async () => {});
  const setErrorDetails = mock((_show: boolean) => {});
  const s = stub({
    error: { message: 'boom' }, // undismissed…
    mode: 'confirm',
    pending: { title: 't', tone: 'normal', run: async () => {} }, // …but the confirm owns the screen
    confirmPending,
    setErrorDetails,
  } as Partial<AppState>);
  dispatchKey(s, key({ name: 'y', sequence: 'y' }), env());
  expect(confirmPending).toHaveBeenCalledTimes(1);
  expect(setErrorDetails).not.toHaveBeenCalled();
});

test('dispatchKey: after a dismissal keys flow to the panes again', () => {
  const dismissed = { message: 'boom' };
  const s = stub({
    error: dismissed,
    errorDismissed: dismissed, // same object → dialog closed
  } as Partial<AppState>);
  dispatchKey(s, key({ name: 'j', sequence: 'j' }), env());
  expect(s.gridDown).toHaveBeenCalledTimes(1); // not swallowed
});

test('dispatchKey: ! reopens the retained error details after dismissal', () => {
  const dismissed = { message: 'boom' };
  const setErrorDetails = mock((_show: boolean) => {});
  const s = stub({
    error: dismissed,
    errorDismissed: dismissed,
    setErrorDetails,
  } as Partial<AppState>);

  dispatchKey(s, key({ sequence: '!' }), env());
  expect(setErrorDetails).toHaveBeenCalledWith(true);
});

test('dispatchKey: X exports the grid view and the selected tree table', () => {
  const exportGrid = mock(() => {});
  dispatchKey(stub({ focus: 'grid', exportGrid } as Partial<AppState>), key({ name: 'X', sequence: 'X', shift: true }), env());
  expect(exportGrid).toHaveBeenCalledTimes(1);

  const exportSelectedTable = mock(() => {});
  dispatchKey(stub({ focus: 'sidebar', exportSelectedTable } as Partial<AppState>), key({ name: 'X', sequence: 'X', shift: true }), env());
  expect(exportSelectedTable).toHaveBeenCalledTimes(1);
});

test('dispatchKey: v marks the table under the tree cursor', () => {
  const toggleMark = mock(() => {});
  dispatchKey(stub({ focus: 'sidebar', toggleMark } as Partial<AppState>), key({ name: 'v', sequence: 'v' }), env());
  expect(toggleMark).toHaveBeenCalledTimes(1);
});

test('dispatchKey: esc in the tree clears all export marks', () => {
  const clearMarks = mock(() => {});
  dispatchKey(stub({ focus: 'sidebar', clearMarks } as Partial<AppState>), key({ name: 'escape' }), env());
  expect(clearMarks).toHaveBeenCalledTimes(1);
});

test('dispatchKey: _/+ resize the sidebar from a nav pane without ctrl or plain-minus aliases', () => {
  const narrowSidebar = mock(() => {});
  const widenSidebar = mock(() => {});
  const s = stub({ focus: 'grid', narrowSidebar, widenSidebar } as Partial<AppState>);

  dispatchKey(s, key({ name: '-', sequence: '_', shift: true }), env());
  dispatchKey(s, key({ name: '=', sequence: '+', shift: true }), env());
  expect(narrowSidebar).toHaveBeenCalledTimes(1);
  expect(widenSidebar).toHaveBeenCalledTimes(1);

  dispatchKey(s, key({ name: '-', sequence: '-' }), env());
  dispatchKey(s, key({ name: '-', sequence: '_', ctrl: true, shift: true }), env());
  dispatchKey(s, key({ name: '=', sequence: '+', ctrl: true, shift: true }), env());
  expect(narrowSidebar).toHaveBeenCalledTimes(1);
  expect(widenSidebar).toHaveBeenCalledTimes(1);
});

test('dispatchKey: _/+ remain literal while the editor owns typing', () => {
  const narrowSidebar = mock(() => {});
  const widenSidebar = mock(() => {});
  const s = stub({ focus: 'editor', narrowSidebar, widenSidebar } as Partial<AppState>);

  dispatchKey(s, key({ name: '-', sequence: '_', shift: true }), env());
  dispatchKey(s, key({ name: '=', sequence: '+', shift: true }), env());
  expect(narrowSidebar).not.toHaveBeenCalled();
  expect(widenSidebar).not.toHaveBeenCalled();
});

test('dispatchKey: ^H/^L jump straight to the tree / results from a nav pane', () => {
  const grid = stub({ focus: 'grid' });
  dispatchKey(grid, key({ name: 'h', ctrl: true }), env());
  expect(grid.focusPane).toHaveBeenCalledWith('sidebar');

  const tree = stub({ focus: 'sidebar' });
  dispatchKey(tree, key({ name: 'l', ctrl: true }), env());
  expect(tree.focusPane).toHaveBeenCalledWith('grid');
});

test('dispatchKey: esc cancels a running export (exporting context)', () => {
  const cancelExport = mock(() => {});
  dispatchKey(stub({ mode: 'exporting', cancelExport } as Partial<AppState>), key({ name: 'escape' }), env());
  expect(cancelExport).toHaveBeenCalledTimes(1);
});

test('dispatchKey: esc cancels an in-flight query', () => {
  const cancelQuery = mock(() => {});
  dispatchKey(stub({ mode: 'querying', cancelQuery } as Partial<AppState>), key({ name: 'escape' }), env());
  expect(cancelQuery).toHaveBeenCalledTimes(1);
});

test('dispatchKey: esc cancels an in-flight AI generation', () => {
  const cancelAssistant = mock(() => {});
  dispatchKey(stub({ mode: 'generating', cancelAssistant } as Partial<AppState>), key({ name: 'escape' }), env());
  expect(cancelAssistant).toHaveBeenCalledTimes(1);
});

test('dispatchKey: ^F repairs only an intact database failure', () => {
  const repairFailedQuery = mock(() => Promise.resolve());
  const editor = stub({
    focus: 'editor',
    repairFailedQuery,
    queryFailure: {
      statement: 'SELECT totl FROM orders',
      databaseError: 'no such column: totl',
    },
  } as Partial<AppState>);

  dispatchKey(editor, key({ name: 'f', ctrl: true }), env());
  dispatchKey(stub({ focus: 'editor', repairFailedQuery } as Partial<AppState>), key({ name: 'f', ctrl: true }), env());

  expect(repairFailedQuery).toHaveBeenCalledTimes(1);
});

test('dispatchKey: g/G jump the tree to its first / last row', () => {
  const treeTop = mock(() => {});
  const treeBottom = mock(() => {});
  const s = stub({ focus: 'sidebar', treeTop, treeBottom } as Partial<AppState>);
  dispatchKey(s, key({ name: 'g', sequence: 'g' }), env());
  dispatchKey(s, key({ name: 'G', sequence: 'G' }), env());
  expect(treeTop).toHaveBeenCalledTimes(1);
  expect(treeBottom).toHaveBeenCalledTimes(1);
});

test('referenced previews open before copying; read-only truncated content cannot be edited or copied', () => {
  const openValue = mock(async () => {});
  const effects = env();
  const source = stub({ openValue, gridRow: 0, gridCol: 0, result: {
    shape: 'keyvalue', columns: [{ name: 'value' }], rows: [['(hash: 1)']],
    valueRefs: [[{ title: 'records', path: ['records'] }]], truncated: false,
  } });
  dispatchKey(source, key({ name: 'y', sequence: 'y' }), effects);
  expect(openValue).toHaveBeenCalledTimes(1);
  expect(effects.copy).not.toHaveBeenCalled();

  const beginEdit = mock(() => {});
  const detail = stub({ beginEdit, inspector: {
    kind: 'cell', mode: 'view', column: 'records', value: 'partial',
    readOnly: true, truncated: true, offset: 0,
  } });
  dispatchKey(detail, key({ name: 'e', sequence: 'e' }), effects);
  dispatchKey(detail, key({ name: 'y', sequence: 'y' }), effects);
  dispatchKey(stub({ inspector: {
    kind: 'record', columns: [{ name: 'value' }], row: ['partial'],
    rowNumber: 1, offset: 0, truncated: true,
  } }), key({ name: 'y', sequence: 'y' }), effects);
  expect(beginEdit).not.toHaveBeenCalled();
  expect(effects.copy).not.toHaveBeenCalled();
});

test('dispatchKey: F12 toggles the debug console from a nav pane, not while typing', () => {
  const nav = env();
  dispatchKey(stub({ focus: 'grid' }), key({ name: 'f12' }), nav);
  expect(nav.toggleConsole).toHaveBeenCalledTimes(1);
  const typing = env();
  dispatchKey(stub({ focus: 'editor' }), key({ name: 'f12' }), typing);
  expect(typing.toggleConsole).not.toHaveBeenCalled();
});
