/**
 * The editor binds the query text to the native SQL <textarea>. Renders the real
 * component through the OpenTUI test renderer and asserts the bound query value
 * (seeded via the textarea's initialValue) is visible.
 */

import { useState } from 'react';
import { test, expect } from 'bun:test';
import type { TextareaRenderable } from '@opentui/core';
import { renderTest } from '../../testing/renderTest.ts';
import { complete } from '../../completion/sqlCompleter.ts';
import { QueryEditor } from '../QueryEditor.tsx';

const SQL = "SELECT count(*) FROM documents WHERE name = 'x';";

test('renders the bound query text in the SQL editor', async () => {
  const h = await renderTest(
    <QueryEditor
      expanded
      queryText={SQL}
      editorCaret={SQL.length}
      statement={null}
      focused
      completions={[]}
      completionsOn
      asking={false}
      nlHistory={[]}
      onNlSubmit={() => {}}
      onEditorChange={() => {}}
      onSubmit={() => {}}
      generating={false}
      assistantExplanation={null}
      assistantKind={null}
      error={null}
      height={8}
      innerWidth={80}
      onPaneClick={() => {}}
    />,
    { width: 90, height: 10 },
  );
  await h.flush();
  await h.flush();
  const frame = h.frame();
  expect(frame).toContain('count(*)');
  expect(frame).toContain('FROM documents');
  h.cleanup();
});

test('a running AI generation advertises its escape cancel action', async () => {
  const h = await renderTest(
    <QueryEditor
      expanded
      queryText="SELECT keep_this_draft"
      editorCaret={22}
      statement={null}
      focused
      completions={[]}
      completionsOn
      asking={false}
      nlHistory={[]}
      onNlSubmit={() => {}}
      onEditorChange={() => {}}
      onSubmit={() => {}}
      generating
      assistantExplanation={null}
      assistantKind={null}
      error="no such column: totl"
      height={8}
      innerWidth={80}
      onPaneClick={() => {}}
    />,
    { width: 90, height: 10 },
  );
  await h.flush();
  await h.flush();
  expect(h.frame()).toContain('Generating SQL… · esc cancel');
  expect(h.frame()).not.toContain('no such column: totl');
  h.cleanup();
});

test('completion feedback shows only whole candidate values without type markers', async () => {
  const h = await renderTest(
    <QueryEditor
      expanded
      queryText="acc"
      editorCaret={3}
      statement={null}
      focused
      completions={[
        { value: 'accounts', kind: 'schema' },
        { value: 'data_source', kind: 'table' },
      ]}
      completionIndex={0}
      completionsOn
      asking={false}
      nlHistory={[]}
      onNlSubmit={() => {}}
      onEditorChange={() => {}}
      onSubmit={() => {}}
      generating={false}
      assistantExplanation={null}
      assistantKind={null}
      error={null}
      height={8}
      innerWidth={20}
      onPaneClick={() => {}}
    />,
    { width: 30, height: 10 },
  );
  await h.flush();
  await h.flush();
  const frame = h.frame();
  expect(frame).toContain('accounts');
  expect(frame).not.toContain('data_sour');
  expect(frame).not.toContain('S:accounts');
  expect(frame).not.toContain('tab/⇧tab select');
  h.cleanup();
});

test('typing after non-ASCII text recomputes completions at the middle caret', async () => {
  const initial = "SELECT '中文' *  users";

  const Fixture = () => {
    const [query, setQuery] = useState(initial);
    const [caret, setCaret] = useState(initial.length);
    const candidates = complete(query, null, caret).candidates;
    return (
      <QueryEditor
        expanded
        queryText={query}
        editorCaret={caret}
        statement={null}
        focused
        completions={candidates}
        completionsOn
        asking={false}
        nlHistory={[]}
        onNlSubmit={() => {}}
        onEditorChange={(text, nextCaret) => {
          setQuery(text);
          setCaret(nextCaret);
        }}
        onSubmit={() => {}}
        generating={false}
        assistantExplanation={null}
        assistantKind={null}
        error={null}
        height={8}
        innerWidth={80}
        onPaneClick={() => {}}
      />
    );
  };

  const h = await renderTest(<Fixture />, { width: 90, height: 10 });
  await h.flush();
  await h.flush();
  for (let i = 0; i < 6; i += 1) h.arrow('left');
  await h.type('FRO');
  await h.until((frame) => frame.includes('FROM'));
  expect(h.frame()).toContain("SELECT '中文' * FRO users");
  h.cleanup();
});

test('a visible-flip (the gear mechanism) preserves the native undo history', async () => {
  // ADR 0013 hides the textarea with `visible` instead of unmounting it exactly
  // so EditBuffer state (undo, selection, scroll) survives the gear flip. This
  // pins that OpenTUI mechanism: were the flip a remount, undo() would find a
  // fresh buffer and return false.
  const taRef: { current: TextareaRenderable | null } = { current: null };
  let setVisible: (v: boolean) => void = () => {};
  const Fixture = () => {
    const [visible, sv] = useState(true);
    setVisible = sv;
    return (
      <box width={40} height={8}>
        <textarea
          ref={(r: TextareaRenderable | null) => { taRef.current = r; }}
          visible={visible}
          focused={visible}
          initialValue=""
        />
      </box>
    );
  };

  const h = await renderTest(<Fixture />, { width: 40, height: 8 });
  await h.type('KEEP GONE');
  await h.until((f) => f.includes('KEEP GONE'));

  setVisible(false);
  await h.flush();
  setVisible(true);
  await h.flush();

  const ta = taRef.current;
  if (!ta) throw new Error('textarea ref was not set');
  expect(ta.plainText).toBe('KEEP GONE'); // buffer survived the flip
  expect(ta.undo()).toBe(true); // and so did its history
  expect(ta.plainText).not.toBe('KEEP GONE');
  h.cleanup();
});

test('collapsed, it echoes the statement behind the grid and flags a kept draft', async () => {
  const h = await renderTest(
    <QueryEditor
      expanded={false}
      queryText="SELECT 1 -- half-written"
      editorCaret={0}
      statement="SELECT * FROM users LIMIT 200"
      focused={false}
      completions={[]}
      completionsOn
      asking={false}
      nlHistory={[]}
      onNlSubmit={() => {}}
      onEditorChange={() => {}}
      onSubmit={() => {}}
      generating={false}
      assistantExplanation={null}
      assistantKind={null}
      error={null}
      height={3}
      innerWidth={80}
      onPaneClick={() => {}}
    />,
    { width: 90, height: 6 },
  );
  await h.flush();
  await h.flush();
  const frame = h.frame();
  expect(frame).toContain('SQL> SELECT * FROM users LIMIT 200');
  expect(frame).toContain('(draft)');
  expect(frame).not.toContain('half-written'); // the draft itself stays hidden
  expect(frame).not.toContain('✦ ask'); // no ask row in the echo bar
  h.cleanup();
});

test('Ask AI arrows recall submitted prompts and then restore the current draft', async () => {
  const submitted: string[] = [];
  const h = await renderTest(
    <QueryEditor
      expanded
      queryText=""
      editorCaret={0}
      statement={null}
      focused
      completions={[]}
      completionsOn
      asking
      nlHistory={['first prompt', 'second prompt']}
      onNlSubmit={(prompt) => submitted.push(prompt)}
      onEditorChange={() => {}}
      onSubmit={() => {}}
      generating={false}
      assistantExplanation={null}
      assistantKind={null}
      error={null}
      height={8}
      innerWidth={80}
      onPaneClick={() => {}}
    />,
    { width: 90, height: 10 },
  );

  await h.type('current draft');
  h.arrow('up');
  await h.until((frame) => frame.includes('second prompt'));
  h.arrow('up');
  await h.until((frame) => frame.includes('first prompt'));
  h.arrow('down');
  await h.until((frame) => frame.includes('second prompt'));
  h.arrow('down');
  await h.until((frame) => frame.includes('current draft'));

  h.enter();
  expect(submitted).toEqual(['current draft']);
  h.cleanup();
});
