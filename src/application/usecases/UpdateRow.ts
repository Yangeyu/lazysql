/** Update exactly one row/document through the source's optional row-write capability. */

import { asRowEditable, type DataSource } from '../../domain/datasource/DataSource.ts';
import type { ObjectRef } from '../../domain/datasource/schema.ts';
import type { RowKey, RowPatch, EditResult } from '../../domain/datasource/edit.ts';
import { err, type Result } from '../../shared/Result.ts';
import {
  UnsupportedCapabilityError,
  attempt,
  type DataSourceError,
} from '../../domain/errors/errors.ts';

export const updateRow = async (
  source: DataSource,
  ref: ObjectRef,
  key: RowKey,
  patch: RowPatch,
): Promise<Result<EditResult, DataSourceError>> => {
  const editable = asRowEditable(source);
  if (!editable) {
    return err(new UnsupportedCapabilityError('source cannot edit rows'));
  }
  return attempt(() => editable.update(ref, key, patch));
};
