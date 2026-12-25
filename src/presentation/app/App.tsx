/**
 * App — composition of the three panes plus the context-aware key map. Input
 * handling dispatches through the command registry to store actions; rendering
 * is a pure projection of store state.
 */

import { useEffect, useMemo } from 'react';
import { useKeyboard, usePaste, useRenderer, useTerminalDimensions } from '@opentui/react';
import { useApp, useStoreApi } from './context.ts';
import { Sidebar } from '../components/Sidebar.tsx';
import { ResultsPanel } from '../components/ResultsPanel.tsx';
import { QueryEditor } from '../components/QueryEditor.tsx';
import { StatusBar } from '../components/StatusBar.tsx';
import { Header } from '../components/Header.tsx';
import { HelpOverlay } from '../components/HelpOverlay.tsx';
import { ErrorOverlay } from '../components/ErrorOverlay.tsx';
import { ConnectionForm } from '../components/ConnectionForm.tsx';
import { CellView } from '../components/CellView.tsx';
import { RecordView } from '../components/RecordView.tsx';
import { CellChoiceEditor } from '../components/CellChoiceEditor.tsx';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import { ActionPalette } from '../components/ActionPalette.tsx';
import { RowInsertForm } from '../components/RowInsertForm.tsx';
import { EnumPicker } from '../components/EnumPicker.tsx';
import { ReferencePicker } from '../components/ReferencePicker.tsx';
import {
  actionEntries,
  helpGroups,
  footerHints,
  deriveContext,
  deriveKeyFlags,
  dispatchKey,
  dispatchPaste,
} from '../keymap/keymap.ts';
import { errorDialogShowing } from './appError.ts';
import { computeLayout } from './layout.ts';
import { buildTree, toConnNodes, dialectLabel, shortTag, groupsBySchema } from '../tree/tree.ts';
import { theme } from '../theme/theme.ts';
import type { Filter } from '../../domain/query/Query.ts';
import type { Clipboard } from '../../application/ports/Clipboard.ts';

interface AppProps {
  /** Where keyboard copy commands write; injected from the composition root. */
  readonly clipboard: Clipboard;
}

/** Compact one-line summary of an active filter, e.g. `label~foo`. */
const filterSummary = (filter: Filter | null): string => {
  if (!filter || filter.conditions.length === 0) return '';
  return filter.conditions
    .map((c) => `${c.column}${c.op === 'contains' ? '~' : ` ${c.op} `}${c.value}`)
    .join(' & ');
};

export const App = ({ clipboard }: AppProps) => {
  const renderer = useRenderer();
  const store = useStoreApi();
  const { width: terminalCols, height: terminalRows } = useTerminalDimensions();

  const status = useApp((s) => s.status);
  const error = useApp((s) => s.error);
  const notice = useApp((s) => s.notice);
  const sidebarPref = useApp((s) => s.sidebarWidth);
  const profiles = useApp((s) => s.profiles);
  const activeId = useApp((s) => s.activeId);
  const objects = useApp((s) => s.objects);
  const rootExpanded = useApp((s) => s.rootExpanded);
  const expandedCats = useApp((s) => s.expandedCats);
  const expandedSchemas = useApp((s) => s.expandedSchemas);
  const treeIndex = useApp((s) => s.treeIndex);
  const marks = useApp((s) => s.marks);
  const focus = useApp((s) => s.focus);
  const current = useApp((s) => s.current);
  const mainTab = useApp((s) => s.mainTab);
  const structure = useApp((s) => s.structure);
  const structureRelations = useApp((s) => s.structureRelations);
  const structureLoading = useApp((s) => s.structureLoading);
  const structureError = useApp((s) => s.structureError);
  const structureScroll = useApp((s) => s.structureScroll);
  const result = useApp((s) => s.result);
  const total = useApp((s) => s.total);
  const page = useApp((s) => s.page);
  const gridRow = useApp((s) => s.gridRow);
  const gridCol = useApp((s) => s.gridCol);
  const sort = useApp((s) => s.sort);
  const filter = useApp((s) => s.filter);
  const filterReturnPoint = useApp((s) => s.filterReturnPoint);
  const mode = useApp((s) => s.mode);
  const treeFilter = useApp((s) => s.treeFilter);
  const connForm = useApp((s) => s.connForm);
  const rowInsert = useApp((s) => s.rowInsert);
  const referencePicker = useApp((s) => s.referencePicker);
  const pending = useApp((s) => s.pending);
  const loading = useApp((s) => s.loading);

  const queryable = useApp((s) => s.queryable);
  const insertable = useApp((s) => s.insertable);
  const editorExpanded = useApp((s) => s.editorExpanded);
  const errorDismissed = useApp((s) => s.errorDismissed);
  const helpOpen = useApp((s) => s.helpOpen);
  const helpScroll = useApp((s) => s.helpScroll);
  const dialogScroll = useApp((s) => s.dialogScroll);
  const actionPalette = useApp((s) => s.actionPalette);
  const inspector = useApp((s) => s.inspector);
  const surface = useApp((s) => s.surface);
  const queryText = useApp((s) => s.queryText);
  const editorCaret = useApp((s) => s.editorCaret);
  const statement = useApp((s) => s.statement);
  const assistantError = useApp((s) => s.assistantError);
  const queryFailure = useApp((s) => s.queryFailure);
  const queryElapsedMs = useApp((s) => s.queryElapsedMs);
  const queryActivity = useApp((s) => s.queryActivity);
  const completions = useApp((s) => s.completions);
  const completionIndex = useApp((s) => s.completionIndex);
  const completionsOn = useApp((s) => s.completionsOn);
  const nlAvailable = useApp((s) => s.nlAvailable);
  const nlHistory = useApp((s) => s.nlHistory);
  const asking = mode === 'nl';
  const generating = mode === 'generating';
  const assistantExplanation = useApp((s) => s.assistantExplanation);
  const assistantKind = useApp((s) => s.assistantKind);

  useEffect(() => {
    void store.getState().init();
  }, [store]);

  useEffect(() => {
    store.getState().resetDialogScroll();
  }, [store, error, pending]);

  // Input handling delegates to the dispatchers: they read live store state,
  // derive the active context, and route keys plus the masked field's paste.
  // Native inputs own all other text editing. Quitting the renderer
  // and writing the clipboard are the effects the store doesn't own, so they're
  // passed in.
  const dispatchEnv = useMemo(
    () => ({
      quit: () => renderer.destroy(),
      copy: (text: string) => clipboard.write(text),
      toggleConsole: () => renderer.console.toggle(),
    }),
    [clipboard, renderer],
  );
  useKeyboard((key) =>
    dispatchKey(store.getState(), key, dispatchEnv),
  );
  usePaste((event) => dispatchPaste(store.getState(), event));

  // Clamp the user's chosen width so the grid always keeps a usable minimum,
  // however narrow the terminal — the sidebar can't eat the whole screen.
  const responsiveSidebarMax = Math.max(
    1,
    Math.min(Math.floor(terminalCols * 0.4), terminalCols - 8),
  );
  const sidebarWidth = Math.min(sidebarPref, responsiveSidebarMax);
  const { viewportCols, editorRows, gridBodyRows, resultsBodyRows, sidebarRows } = computeLayout(
    terminalCols,
    terminalRows,
    queryable,
    sidebarWidth,
    editorExpanded,
  );
  const gridFocused = focus === 'grid';

  // Mirror the grid's visible height into the store so half-page cursor jumps
  // (^d/^u) can size themselves; the store can't see the layout otherwise.
  useEffect(() => {
    store.getState().setGridViewport(gridBodyRows);
  }, [store, gridBodyRows]);

  // The active connection's display name + driver tag are derived from the
  // single source of truth (profiles + activeId), not stored separately.
  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === activeId) ?? null,
    [profiles, activeId],
  );
  const connectionName = activeProfile?.name ?? null;
  const driverTag = activeProfile ? shortTag(dialectLabel(activeProfile.driver)) : null;
  const treeRows = useMemo(
    () =>
      buildTree({
        connections: toConnNodes(profiles, activeId),
        objects,
        rootExpanded,
        expandedCats,
        expandedSchemas,
        filter: treeFilter,
        groupBySchema: activeProfile ? groupsBySchema(activeProfile.driver) : false,
      }),
    [profiles, activeId, objects, rootExpanded, expandedCats, expandedSchemas, treeFilter, activeProfile],
  );

  const flags = useMemo(
    () => deriveKeyFlags({
      queryable,
      nlAvailable,
      insertable,
      current,
      error,
      surface,
      filterReturnPoint,
      queryFailure,
      inspector,
      referencePicker,
    }),
    [
      queryable,
      nlAvailable,
      insertable,
      current,
      error,
      surface,
      filterReturnPoint,
      queryFailure,
      inspector,
      referencePicker,
    ],
  );
  const context = deriveContext({ inspector, mode, focus, surface, mainTab, referencePicker, rowInsert });
  const actions = useMemo(
    () => actionPalette ? actionEntries(context, flags, actionPalette.query) : [],
    [actionPalette, context, flags],
  );

  const rowsInPage = result?.rows.length ?? 0;
  const from = total === 0 ? 0 : page.offset + 1;
  const to = page.offset + rowsInPage;
  // Absolute 1-based position of the grid cursor across pages (0 when empty).
  const cursorRow = rowsInPage > 0 ? page.offset + gridRow + 1 : 0;

  // The persistent background — ALWAYS rendered, so the `?` help and the cell
  // inspector float OVER it (lazygit-style) rather than replacing it.
  const background = status === 'connecting' ? (
    <box flexGrow={1} alignItems="center" justifyContent="center">
      <text fg={theme.yellow}>◢◣◤◥ connecting…</text>
    </box>
  ) : (
    // Three self-contained bordered panels; App is pure layout here. Every panel
    // owns its full border and keeps a constant identity. A 1-cell `gap` sets the
    // sidebar off from the main column; the right column stacks the editor over
    // the results panel flush (gap 0) for a compact, single-rule divider.
    <box flexDirection="row" flexGrow={1} gap={1}>
      <Sidebar
        rows={treeRows}
        selectedIndex={treeIndex}
        focused={focus === 'sidebar'}
        width={sidebarWidth}
        marks={marks}
        viewportRows={sidebarRows}
        filter={treeFilter}
        editing={mode === 'treeFilter'}
        onRowClick={(i) => store.getState().clickTree(i)}
        onPaneClick={() => store.getState().focusPane('sidebar')}
        onScroll={(dir) =>
          dir === 'up' ? store.getState().treeUp() : store.getState().treeDown()
        }
        onFilterInput={(v) => store.getState().setTreeFilter(v)}
        onFilterSubmit={() => store.getState().commitTreeFilter()}
      />
      <box flexDirection="column" flexGrow={1} gap={0}>
        {queryable ? (
          <QueryEditor
            expanded={editorExpanded}
            queryText={queryText}
            editorCaret={editorCaret}
            statement={statement}
            focused={focus === 'editor'}
            asking={asking}
            nlHistory={nlHistory}
            completionsOn={completionsOn}
            onNlSubmit={(p) => void store.getState().generateFromNl(p)}
            onEditorChange={(t, c) => store.getState().setQuery(t, c)}
            onSubmit={() => store.getState().submitEditor()}
            completions={completions}
            completionIndex={completionIndex}
            onCompletionClick={(index) => store.getState().acceptCompletion(index)}
            generating={generating}
            assistantExplanation={assistantExplanation}
            assistantKind={assistantKind}
            error={assistantError ?? queryFailure?.databaseError ?? null}
            height={editorRows}
            innerWidth={viewportCols}
            onPaneClick={() => store.getState().focusPane('editor')}
          />
        ) : null}
        <ResultsPanel
          focused={gridFocused}
          onPaneClick={() => store.getState().focusPane('grid')}
          onScroll={(dir) => {
            const s = store.getState();
            if (surface === 'browse' && mainTab === 'ddl') {
              if (dir === 'up') s.scrollStructure(-1);
              else if (dir === 'down') s.scrollStructure(1);
              return;
            }
            if (dir === 'up') s.gridUp();
            else if (dir === 'down') s.gridDown();
            else if (dir === 'left') s.gridLeft();
            else s.gridRight();
          }}
          surface={surface}
          mainTab={mainTab}
          current={current}
          queryElapsedMs={queryElapsedMs}
          queryActivity={queryActivity}
          result={result}
          gridRow={gridRow}
          gridCol={gridCol}
          sort={sort}
          loading={loading}
          viewportRows={gridBodyRows}
          structureRows={resultsBodyRows}
          viewportCols={viewportCols}
          onCellClick={(r, c) => store.getState().clickGrid(r, c)}
          onHeaderClick={(col) => {
            const state = store.getState();
            state.clickGrid(null, col);
            if (state.surface === 'browse') void state.applySort();
          }}
          onTabSelect={(tab) => store.getState().setMainTab(tab)}
          structure={structure}
          structureRelations={structureRelations}
          structureLoading={structureLoading}
          structureError={structureError}
          structureScroll={structureScroll}
          onStructureViewport={(m) => store.getState().setStructureViewport(m)}
        />
      </box>
    </box>
  );

  // Floating layers, composited over the background by <Overlay> (absolute, so
  // they add no height to the frame). Only one shows at a time; the panes behind
  // stay visible, exactly like lazygit's menus. A staged confirm takes precedence
  // — it's the most urgent thing on screen and owns the y/n keys.
  const overlay = actionPalette ? (
    <ActionPalette
      entries={actions}
      query={actionPalette.query}
      index={actionPalette.index}
      termRows={terminalRows}
      termCols={terminalCols}
      onMove={(delta) => store.getState().moveAction(delta, actions.length)}
      onRun={(entry) => {
        const state = store.getState();
        state.closeActions();
        entry.run(state, dispatchEnv);
      }}
    />
  ) : mode === 'confirm' && pending ? (
    <ConfirmDialog
      title={pending.title}
      statement={pending.statement}
      details={pending.details}
      tone={pending.tone}
      choice={pending.choice}
      termRows={terminalRows}
      termCols={terminalCols}
      offset={dialogScroll}
      onScroll={(delta) => store.getState().scrollDialog(delta)}
      onViewport={(max) => store.getState().setDialogViewport(max)}
    />
  ) : connForm ? (
    <ConnectionForm
      form={connForm}
      termRows={terminalRows}
      termCols={terminalCols}
      onFieldInput={(k, v) => store.getState().connFormSetField(k, v)}
      onFocusRow={(i) => store.getState().connFormFocus(i)}
      onButton={(i) => store.getState().connFormPressButton(i)}
      onCopyUrl={() => store.getState().connFormCopyUrl(dispatchEnv.copy)}
    />
  ) : error && errorDialogShowing({ error, errorDismissed, mode, pending, connForm }) ? (
    <ErrorOverlay
      error={error}
      termRows={terminalRows}
      termCols={terminalCols}
      offset={dialogScroll}
      onScroll={(delta) => store.getState().scrollDialog(delta)}
      onViewport={(max) => store.getState().setDialogViewport(max)}
    />
  ) : referencePicker ? (
    <ReferencePicker
      picker={referencePicker}
      hints={footerHints(context, flags)}
      termRows={terminalRows}
      termCols={terminalCols}
      onQuery={(query) => store.getState().setReferenceQuery(query)}
      onSearch={() => store.getState().applyReferenceSearch()}
      onSelect={(index) => store.getState().selectReferencePicker(index)}
      onChoose={() => store.getState().chooseReference()}
    />
  ) : rowInsert?.picker ? (
    <EnumPicker
      draft={rowInsert}
      picker={rowInsert.picker}
      hints={footerHints(context, flags)}
      termRows={terminalRows}
      termCols={terminalCols}
      onQuery={(query) => store.getState().setEnumPickerQuery(query)}
      onSelect={(index) => store.getState().selectEnumPicker(index)}
      onChoose={() => store.getState().applyEnumPick()}
    />
  ) : rowInsert ? (
    <RowInsertForm
      draft={rowInsert}
      hints={footerHints(context, flags)}
      termRows={terminalRows}
      termCols={terminalCols}
      onFieldInput={(index, value) => store.getState().setInsertFieldValue(index, value)}
      onFieldSelect={(index) => store.getState().selectInsertField(index)}
      onSubmit={() => store.getState().submitInsert()}
    />
  ) : helpOpen ? (
    <HelpOverlay
      groups={helpGroups(context, flags)}
      termRows={terminalRows}
      termCols={terminalCols}
      offset={helpScroll}
      onScroll={(delta) => store.getState().scrollHelp(delta)}
      onViewport={(max) => store.getState().setHelpViewport(max)}
    />
  ) : inspector?.kind === 'valueLoad' ? (
    <CellView
      key="value-load"
      column={inspector.title}
      value={inspector.state === 'loading' ? 'Loading…' : `Unable to read value: ${inspector.message ?? 'Read failed'}`}
      offset={inspector.offset}
      mode="view"
      readOnly
      hints={footerHints(context, flags)}
      termRows={terminalRows}
      termCols={terminalCols}
      onScroll={(delta) => store.getState().scrollInspector(delta)}
      onViewport={(max) => store.getState().setInspectorViewport(max)}
      onEditSubmit={(draft) => store.getState().submitEdit(draft)}
    />
  ) : inspector?.kind === 'record' ? (
    <RecordView
      columns={inspector.columns}
      row={inspector.row}
      rowNumber={inspector.rowNumber}
      truncated={inspector.truncated}
      notice={inspector.notice}
      offset={inspector.offset}
      hints={footerHints(context, flags)}
      termRows={terminalRows}
      termCols={terminalCols}
      onScroll={(delta) => store.getState().scrollInspector(delta)}
      onViewport={(max) => store.getState().setInspectorViewport(max)}
    />
  ) : inspector?.kind === 'cell' && inspector.mode === 'edit' && inspector.editor.kind === 'choice' ? (
    <CellChoiceEditor
      column={inspector.column}
      editor={inspector.editor}
      hints={footerHints(context, flags)}
      termRows={terminalRows}
      termCols={terminalCols}
      onQuery={(query) => store.getState().setCellChoiceQuery(query)}
      onSelect={(index) => store.getState().selectCellChoice(index)}
      onChoose={() => store.getState().applyCellChoice()}
    />
  ) : inspector?.kind === 'cell' && inspector.mode === 'edit' && inspector.editor.kind === 'text' ? (
    <CellView
      key="cell-text-edit"
      column={inspector.column}
      value={inspector.value}
      temporalKind={inspector.temporalKind}
      offset={inspector.offset}
      mode="edit"
      seed={inspector.editor.seed}
      allowNull={inspector.editor.allowNull}
      allowEmpty={inspector.editor.allowEmpty}
      hints={footerHints(context, flags)}
      termRows={terminalRows}
      termCols={terminalCols}
      onScroll={(delta) => store.getState().scrollInspector(delta)}
      onViewport={(max) => store.getState().setInspectorViewport(max)}
      onEditSubmit={(draft) => store.getState().submitEdit(draft)}
    />
  ) : inspector?.kind === 'cell' && inspector.mode === 'view' ? (
    <CellView
      key="cell-view"
      column={inspector.column}
      value={inspector.value}
      temporalKind={inspector.temporalKind}
      readOnly={inspector.readOnly}
      truncated={inspector.truncated}
      notice={inspector.notice}
      offset={inspector.offset}
      mode="view"
      hints={footerHints(context, flags)}
      termRows={terminalRows}
      termCols={terminalCols}
      onScroll={(delta) => store.getState().scrollInspector(delta)}
      onViewport={(max) => store.getState().setInspectorViewport(max)}
      onEditSubmit={(draft) => store.getState().submitEdit(draft)}
    />
  ) : null;

  return (
    // position="relative" anchors the absolute overlays to the full screen.
    <box
      position="relative"
      flexDirection="column"
      height={terminalRows}
      width={terminalCols}
    >
      <Header
        width={terminalCols}
        connectionName={connectionName}
        driverTag={driverTag}
        connected={activeId !== null}
        objectName={surface === 'browse' ? current?.name ?? null : null}
        from={from}
        to={to}
        total={total}
        cursorRow={cursorRow}
        filterSummary={surface === 'browse' ? filterSummary(filter) : ''}
        nlAvailable={nlAvailable}
      />
      <box flexGrow={1} flexDirection="column">
        {background}
      </box>
      <StatusBar
        width={terminalCols}
        status={status}
        error={error}
        notice={notice}
        context={context}
        flags={flags}
        mode={mode}
        markCount={marks.size}
        filterInitial={
          filter?.conditions.find(
            (c) => c.column === (result?.columns[gridCol]?.name ?? ''),
          )?.value ?? ''
        }
        filterColumn={result?.columns[gridCol]?.name ?? null}
        onFilterSubmit={(v) => void store.getState().commitFilter(v)}
      />
      {/* drawn last so it composites on top of every pane and the status bar */}
      {overlay}
    </box>
  );
};
