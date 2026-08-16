import { expect, test } from 'bun:test';
import { ConstraintIdGenerator } from '../ConstraintIdGenerator.ts';

test('generates IDs that satisfy the declared field format', () => {
  const generator = new ConstraintIdGenerator();
  const text = generator.generate({ kind: 'randomText', length: 17, alphabet: 'ABC123' });
  expect(text.ok).toBe(true);
  if (text.ok) expect(text.value).toMatch(/^[ABC123]{17}$/);

  const uuid = generator.generate({ kind: 'uuid' });
  expect(uuid.ok).toBe(true);
  if (uuid.ok) {
    expect(uuid.value).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  }
});

test('rejects an invalid configured length', () => {
  const result = new ConstraintIdGenerator().generate({
    kind: 'randomText',
    length: 0,
    alphabet: 'ab',
  });
  expect(result.ok).toBe(false);
});

test('rejects an unusable configured alphabet', () => {
  const result = new ConstraintIdGenerator().generate({
    kind: 'randomText',
    length: 12,
    alphabet: 'a',
  });
  expect(result.ok).toBe(false);
});
