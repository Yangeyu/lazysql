/** Translate SQL character constraints into the source-agnostic ID formats
 * consumed by the program generator. Unsupported types remain undeclared. */

import type { IdGenerationConstraint } from '../../../domain/datasource/schema.ts';

const DEFAULT_TEXT_ID_LENGTH = 32;
const MAX_FIXED_ID_LENGTH = 128;
const OPAQUE_ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

const positiveLength = (value: unknown): number | undefined => {
  const length = Number(value);
  return Number.isSafeInteger(length) && length > 0 ? length : undefined;
};

const declaredLength = (dataType: string): number | undefined => {
  const match = dataType.match(/\(\s*(\d+)\s*\)/);
  return positiveLength(match?.[1]);
};

export const idGenerationForSqlType = (
  dataType: string,
  maximumLength?: unknown,
): IdGenerationConstraint | undefined => {
  const type = dataType.trim().toLowerCase();
  if (/^uuid\b/.test(type)) return { kind: 'uuid' };

  const textLike = /^(?:character varying|varchar|nvarchar|character|char|nchar|text|tinytext|mediumtext|longtext|citext|clob)\b/.test(type);
  if (!textLike) return undefined;

  const limit = positiveLength(maximumLength) ?? declaredLength(type);
  const fixed = /^(?:char|nchar)\b/.test(type) || /^character(?:\s*\(|$)/.test(type);
  if (fixed && (limit === undefined || limit > MAX_FIXED_ID_LENGTH)) return undefined;

  return {
    kind: 'randomText',
    length: fixed
      ? (limit ?? DEFAULT_TEXT_ID_LENGTH)
      : Math.min(limit ?? DEFAULT_TEXT_ID_LENGTH, DEFAULT_TEXT_ID_LENGTH),
    alphabet: OPAQUE_ID_ALPHABET,
  };
};
