export interface ScrollWindow<T> {
  readonly top: number;
  readonly maxScroll: number;
  readonly visible: readonly T[];
}

/** Clamp and slice a vertical list. Every scrollable overlay uses this geometry,
 * so keyboard, wheel, counters and footer placement agree on the same rows. */
export const scrollWindow = <T>(
  rows: readonly T[],
  offset: number,
  viewportRows: number,
): ScrollWindow<T> => {
  const size = Math.max(0, viewportRows);
  const maxScroll = Math.max(0, rows.length - size);
  const top = Math.max(0, Math.min(offset, maxScroll));
  return { top, maxScroll, visible: rows.slice(top, top + size) };
};
