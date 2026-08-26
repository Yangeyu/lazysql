/**
 * Presentation-only projection of an adapter-declared instant into a local
 * timezone. The stored value is never replaced: editors, clipboard actions,
 * exports and the compact grid continue to consume the original CellValue.
 */

import type {
  CellValue,
  TemporalKind,
} from '../../domain/datasource/ResultSet.ts';

const EXPLICIT_OFFSET = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;
const formatters = new Map<string, Intl.DateTimeFormat>();

const formatterFor = (timeZone: string): Intl.DateTimeFormat => {
  const cached = formatters.get(timeZone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  });
  formatters.set(timeZone, formatter);
  return formatter;
};

const systemTimeZone = (): string =>
  Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

/** Format the parenthesized annotation's contents, or null when conversion is
 * not semantically safe. An explicitly offset local datetime is self-anchored;
 * an offset-free wall time is deliberately left untouched. */
export const formatLocalTimeAnnotation = (
  value: CellValue,
  temporalKind: TemporalKind | undefined,
  timeZone: string = systemTimeZone(),
): string | null => {
  if (typeof value !== 'string') return null;
  const convertible = temporalKind === 'instant' ||
    (temporalKind === 'localDateTime' && EXPLICIT_OFFSET.test(value));
  if (!convertible) return null;

  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return null;
  const date = new Date(timestamp);
  try {
    const parts = new Map(
      formatterFor(timeZone)
        .formatToParts(date)
        .map((part) => [part.type, part.value]),
    );
    const year = parts.get('year');
    const month = parts.get('month');
    const day = parts.get('day');
    const hour = parts.get('hour');
    const minute = parts.get('minute');
    const second = parts.get('second');
    const zoneName = parts.get('timeZoneName');
    if (!year || !month || !day || !hour || !minute || !second || !zoneName) {
      return null;
    }
    const offset = zoneName === 'GMT' || zoneName === 'UTC'
      ? '+00:00'
      : zoneName.replace(/^GMT/, '');
    if (!/^[+-]\d{2}:\d{2}$/.test(offset)) return null;
    const millis = date.getUTCMilliseconds().toString().padStart(3, '0');
    return `local ${year}-${month}-${day} ${hour}:${minute}:${second}.${millis} ${offset} · ${timeZone}`;
  } catch {
    return null;
  }
};

/** Append the local projection to display lines without changing the raw value
 * used by clipboard/edit/export paths. */
export const withLocalTimeAnnotation = (
  lines: readonly string[],
  value: CellValue,
  temporalKind: TemporalKind | undefined,
): readonly string[] => {
  const annotation = formatLocalTimeAnnotation(value, temporalKind);
  if (!annotation || lines.length === 0) return lines;
  const last = lines.length - 1;
  return lines.map((line, index) =>
    index === last ? `${line}  (${annotation})` : line,
  );
};
