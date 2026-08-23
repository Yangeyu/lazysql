/** Shared matching and index rules for searchable single-value pickers. */

export const filterChoiceValues = <T>(
  values: readonly T[],
  query: string,
  textOf: (value: T) => string,
): readonly T[] => {
  const needle = query.trim().toLowerCase();
  return needle === ''
    ? values
    : values.filter((value) => textOf(value).toLowerCase().includes(needle));
};

/** Clamp a requested picker row, or return null when there is no choice. */
export const clampChoiceIndex = (count: number, index: number): number | null =>
  count === 0 ? null : Math.max(0, Math.min(count - 1, index));
