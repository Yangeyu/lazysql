/** Cryptographically secure ID generation for source-declared field formats. */

import { randomInt, randomUUID } from 'node:crypto';
import type { IdGenerator } from '../../application/ports/IdGenerator.ts';
import { IdGenerationError } from '../../domain/errors/errors.ts';
import { err, ok, type Result } from '../../shared/Result.ts';

const randomText = (length: number, alphabet: readonly string[]): string => {
  let value = '';
  for (let index = 0; index < length; index += 1) {
    value += alphabet[randomInt(alphabet.length)];
  }
  return value;
};

export class ConstraintIdGenerator implements IdGenerator {
  generate(
    constraint: Parameters<IdGenerator['generate']>[0],
  ): Result<string, IdGenerationError> {
    try {
      if (constraint.kind === 'uuid') return ok(randomUUID());
      if (!Number.isSafeInteger(constraint.length) || constraint.length < 1) {
        return err(new IdGenerationError('ID length must be a positive integer'));
      }
      const alphabet = [...constraint.alphabet];
      if (alphabet.length < 2 || new Set(alphabet).size !== alphabet.length) {
        return err(new IdGenerationError('ID alphabet must contain at least two unique characters'));
      }
      return ok(randomText(constraint.length, alphabet));
    } catch (cause) {
      return err(new IdGenerationError('could not generate ID', cause));
    }
  }
}
