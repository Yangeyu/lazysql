import { expect, test } from 'bun:test';
import { formatLocalTimeAnnotation } from '../localTime.ts';

test('formats an instant in the requested local time zone', () => {
  expect(
    formatLocalTimeAnnotation(
      '2026-08-27T02:30:00.000Z',
      'instant',
      'Asia/Shanghai',
    ),
  ).toBe('local 2026-08-27 10:30:00.000 +08:00 · Asia/Shanghai');
});

test('respects daylight-saving offsets at the instant being displayed', () => {
  expect(
    formatLocalTimeAnnotation(
      '2026-07-15T12:00:00.000Z',
      'instant',
      'America/New_York',
    ),
  ).toContain('08:00:00.000 -04:00');
  expect(
    formatLocalTimeAnnotation(
      '2026-01-15T12:00:00.000Z',
      'instant',
      'America/New_York',
    ),
  ).toContain('07:00:00.000 -05:00');
});

test('never assigns an offset to a wall-clock date or time', () => {
  expect(
    formatLocalTimeAnnotation(
      '2026-08-27 02:30:00',
      'localDateTime',
      'Asia/Shanghai',
    ),
  ).toBeNull();
  expect(formatLocalTimeAnnotation('2026-08-27', 'date', 'Asia/Shanghai')).toBeNull();
  expect(formatLocalTimeAnnotation('02:30:00', 'time', 'Asia/Shanghai')).toBeNull();
});

test('an explicitly offset local datetime is safe to convert, but invalid text is not', () => {
  expect(
    formatLocalTimeAnnotation(
      '2026-08-27 02:30:00+00:00',
      'localDateTime',
      'Asia/Shanghai',
    ),
  ).toContain('10:30:00.000 +08:00');
  expect(
    formatLocalTimeAnnotation('not-a-date', 'instant', 'Asia/Shanghai'),
  ).toBeNull();
});

test('accepts an instant with a compact numeric offset', () => {
  expect(
    formatLocalTimeAnnotation(
      '2026-08-27 02:30:00+00',
      'instant',
      'Asia/Shanghai',
    ),
  ).toContain('10:30:00.000 +08:00');
});
