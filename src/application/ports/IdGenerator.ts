/** Outbound port for creating an application-owned ID from a field constraint.
 * Implementations must return a value matching the constraint and never throw. */

import type { IdGenerationConstraint } from '../../domain/datasource/schema.ts';
import type { IdGenerationError } from '../../domain/errors/errors.ts';
import type { Result } from '../../shared/Result.ts';

export interface IdGenerator {
  generate(constraint: IdGenerationConstraint): Result<string, IdGenerationError>;
}
