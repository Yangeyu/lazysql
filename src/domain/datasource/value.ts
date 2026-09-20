import type { CellValue } from './ResultSet.ts';

/** A source-owned address, not a value. Presentation never interprets its path. */
export interface ValueReference {
  readonly title: string;
  readonly path: readonly string[];
}

/** Displayable content adapted by its source. Incomplete reads cannot be copied
 * or edited as complete values; notice explains the source's read limit. */
export interface ValueContent {
  readonly value: CellValue;
  readonly truncated: boolean;
  readonly notice?: string;
}
