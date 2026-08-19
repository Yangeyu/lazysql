/** Relational row-insert overlay. Each field keeps an explicit omit/NULL/value
 * state; only the focused user field is a live native input, so cursor editing
 * stays with OpenTUI while the draft remains durable across field navigation.
 * Declared enum columns are the exception: their value set is closed, so the
 * field shows its value and `⏎` opens a picker instead of accepting free text.
 * Pickers (also references) have no native input to draw a cursor, so the
 * focused field's value cell wears the focusBg/focusFg surface instead. */

import React from 'react';
import { TextAttributes } from '@opentui/core';
import stringWidth from 'string-width';
import type {
  InsertFieldDraft,
  RowInsertDraft,
} from '../app/slices/rowInsert.ts';
import {
  insertBehaviorOf,
  type InsertBehavior,
} from '../../domain/datasource/schema.ts';
import { Overlay } from './Overlay.tsx';
import { truncateByWidth } from './wrapText.ts';
import { INPUT_CURSOR, theme } from '../theme/theme.ts';

interface Props {
  readonly draft: RowInsertDraft;
  readonly hints: string;
  readonly termRows: number;
  readonly termCols: number;
  readonly onFieldInput: (index: number, value: string) => void;
  readonly onFieldSelect: (index: number) => void;
  readonly onSubmit: () => void;
}

const isEnumField = (field: InsertFieldDraft): boolean =>
  field.source.kind === 'user' && (field.column.enumValues?.length ?? 0) > 0;

/** The short kind tag shown between the label and the value. */
const fieldTag = (field: InsertFieldDraft, behavior: InsertBehavior): string => {
  const { input } = field;
  if (input.kind === 'null') return 'NULL';
  if (field.source.kind === 'program') return 'auto ID';
  if (field.source.kind === 'reference') {
    return input.kind === 'bound' ? 'reference' : `choose ${field.source.relation.to.name}`;
  }
  if (field.source.kind === 'database') return behavior.kind;
  if (input.kind === 'value') return 'value';
  if (behavior.kind === 'required') return 'required';
  if (behavior.kind === 'nullable') return 'omit→NULL';
  return behavior.kind;
};

/** What an empty field shows: the database's own plan where known, else the
 *  expected interaction for the field's source. */
const fieldPlaceholder = (
  field: InsertFieldDraft,
  behavior: InsertBehavior,
): string => {
  const { input } = field;
  const expression = 'expression' in behavior ? behavior.expression : undefined;
  if (field.source.kind === 'program') return '<generated once for this draft>';
  if (field.source.kind === 'reference') {
    return behavior.kind === 'required'
      ? `<Enter: choose ${field.source.relation.to.name}>`
      : `<optional ${field.source.relation.to.name}>`;
  }
  if (field.source.kind === 'database') {
    return `<${behavior.kind}${expression ? `: ${expression}` : ''}>`;
  }
  if (isEnumField(field)) {
    if (input.kind === 'omit') {
      if (behavior.kind === 'default') {
        return `<default${behavior.expression ? `: ${behavior.expression}` : ''}>`;
      }
      return behavior.kind === 'required' ? '<⏎ choose>' : '<omitted → NULL>';
    }
    if (input.kind === 'null') return 'NULL';
    return '<⏎ choose>';
  }
  if (input.kind === 'omit') {
    if (behavior.kind === 'required') return '<required value>';
    if (behavior.kind === 'default') {
      return `<default${expression ? `: ${expression}` : ''}>`;
    }
    return '<omitted → NULL>';
  }
  return input.kind === 'null' ? 'NULL' : '<empty string>';
};

const RowInsertFormImpl = ({
  draft,
  hints,
  termRows,
  termCols,
  onFieldInput,
  onFieldSelect,
  onSubmit,
}: Props) => {
  const width = Math.max(1, Math.min(termCols - 2, 96));
  const innerWidth = Math.max(1, width - 4);
  const height = Math.max(1, Math.min(termRows, Math.max(1, draft.fields.length) + 5));
  const bodyRows = Math.max(0, height - 5);
  const maxTop = Math.max(0, draft.fields.length - bodyRows);
  const top = Math.max(0, Math.min(maxTop, draft.index - bodyRows + 1));
  const visible = draft.fields.slice(top, top + bodyRows);
  const tagWidth = Math.min(13, Math.max(0, innerWidth - 2));
  const minimumValueWidth = Math.min(24, Math.max(8, Math.floor(innerWidth * 0.35)));
  const labelLimit = Math.max(1, innerWidth - tagWidth - minimumValueWidth);
  const desiredLabelWidth = Math.max(
    1,
    ...draft.fields.map((field) => stringWidth(field.column.name) + 2),
  );
  const labelWidth = Math.min(26, desiredLabelWidth, labelLimit);
  const valueWidth = Math.max(1, innerWidth - labelWidth - tagWidth);
  const active = draft.fields[draft.index];
  const activeEnum = active != null && isEnumField(active);
  const booleanChoice =
    active?.source.kind === 'user' && active.column.valueKind === 'boolean';
  const progress = draft.fields.length > 0
    ? `${Math.min(draft.index + 1, draft.fields.length)}/${draft.fields.length}`
    : '0/0';

  return (
    <Overlay termRows={termRows} termCols={termCols} width={width} height={height}>
      <text wrapMode="none">
        <span bg={theme.accent} fg={theme.onAccent} attributes={TextAttributes.BOLD}>
          {' quick add '}
        </span>
        <b>{` ${truncateByWidth(draft.ref.name, Math.max(1, innerWidth - 13))}`}</b>
      </text>

      {visible.length === 0 ? (
        <text wrapMode="none" fg={theme.muted}>
          {truncateByWidth('No writable columns — Enter reviews an omission-only insert.', innerWidth)}
        </text>
      ) : (
        visible.map((field, visibleIndex) => {
          const index = top + visibleIndex;
          const { input, column } = field;
          const behavior = insertBehaviorOf(column);
          const navigable = field.source.kind === 'user' || field.source.kind === 'reference';
          const enumField = isEnumField(field);
          const textEditable = field.source.kind === 'user' && !enumField;
          const focused = navigable && index === draft.index;
          const value = input.kind === 'value'
            ? input.text
            : input.kind === 'bound'
              ? String(input.value)
              : '';
          const tag = fieldTag(field, behavior);
          const placeholder = fieldPlaceholder(field, behavior);
          return (
            <box
              key={column.name}
              flexDirection="row"
              onMouseDown={() => onFieldSelect(index)}
            >
              <text
                wrapMode="none"
                width={labelWidth}
                fg={focused ? theme.accent : theme.muted}
              >
                {truncateByWidth(`${focused ? '› ' : '  '}${column.name}`, labelWidth)}
              </text>
              {tagWidth > 0 ? (
                <text
                  wrapMode="none"
                  width={tagWidth}
                  fg={
                    behavior.kind === 'required' && input.kind === 'omit'
                      ? theme.yellow
                      : input.kind === 'null'
                        ? theme.yellow
                        : input.kind === 'value' || input.kind === 'bound'
                          ? theme.green
                          : theme.muted
                  }
                >
                  {truncateByWidth(`[${tag}]`, tagWidth)}
                </text>
              ) : null}
              {focused && textEditable ? (
                <input
                  value={value}
                  placeholder={placeholder}
                  focused
                  width={valueWidth}
                  textColor={input.kind === 'value' ? theme.cyan : theme.muted}
                  cursorStyle={INPUT_CURSOR}
                  cursorColor={theme.accent}
                  onInput={(next) => onFieldInput(index, next)}
                  onSubmit={onSubmit}
                />
              ) : (
                // The focused picker field has no native input to draw a cursor,
                // so the value cell carries the same focus surface as a focused
                // grid cell — the one "you are here" affordance left to it.
                <text
                  wrapMode="none"
                  width={valueWidth}
                  fg={
                    input.kind === 'value' || input.kind === 'bound'
                      ? theme.cyan
                      : focused
                        ? theme.focusFg
                        : theme.muted
                  }
                  bg={focused ? theme.focusBg : undefined}
                >
                  {truncateByWidth(value || placeholder, valueWidth)}
                </text>
              )}
            </box>
          );
        })
      )}

      <text wrapMode="none" fg={draft.error ? theme.red : theme.muted}>
        {truncateByWidth(
          draft.error
            ? `⚠ ${draft.error}`
            : active?.source.kind === 'reference'
              ? `${progress} · Enter choose ${active.source.relation.to.name} · ^D omit · ^N NULL`
              : activeEnum
                ? `${progress} · ⏎ choose value · ^Space cycle · ^D omit · ^N NULL`
                : `${progress} · type=value · ^D omit · ^N NULL${booleanChoice ? ' · ^Space choice' : ''}`,
          innerWidth,
        )}
      </text>
      <text wrapMode="none" fg={theme.border}>
        {truncateByWidth(hints, innerWidth)}
      </text>
    </Overlay>
  );
};

export const RowInsertForm = React.memo(RowInsertFormImpl);
