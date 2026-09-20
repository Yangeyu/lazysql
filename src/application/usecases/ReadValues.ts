import { asValueReadable, type DataSource } from '../../domain/datasource/DataSource.ts';
import type { Row } from '../../domain/datasource/ResultSet.ts';
import type { ValueContent, ValueReference } from '../../domain/datasource/value.ts';
import { attempt, UnsupportedCapabilityError, type DataSourceError } from '../../domain/errors/errors.ts';
import { err, type Result } from '../../shared/Result.ts';

/** Resolve a selected cell or row through its source, retaining loaded values. */
export const readValues = async (
  source: DataSource,
  values: Row,
  references: readonly (ValueReference | null)[],
  signal?: AbortSignal,
): Promise<Result<readonly ValueContent[], DataSourceError>> => {
  const readable = asValueReadable(source);
  if (!readable) return err(new UnsupportedCapabilityError('value content is not available for this source'));
  return attempt(() => Promise.all(values.map((value, index) => {
    const reference = references[index];
    return reference ? readable.readValue(reference, signal) : { value, truncated: false };
  })));
};
