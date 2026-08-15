import { expect, test } from 'bun:test';
import {
  evaluateRegressionGate,
  parseBaseline,
  type EvalBaseline,
  type EvalIdentity,
  type EvalResult,
} from '../regressionGate.ts';

const identity: EvalIdentity = {
  casesVersion: 2,
  fingerprint: 'fixture-a',
  provider: 'provider-a',
  model: 'model-a',
  dialect: 'sqlite',
};

const baseline: EvalBaseline = {
  ...identity,
  passed: 2,
  total: 2,
  verdicts: { first: 'ok', second: 'extra-cols' },
};

const perfect: readonly EvalResult[] = [
  { id: 'first', verdict: 'ok' },
  { id: 'second', verdict: 'ok' },
];

test('a missing baseline permits only a perfect current run', () => {
  expect(evaluateRegressionGate(perfect, identity, null)).toMatchObject({
    ok: true,
    comparable: false,
  });
  expect(evaluateRegressionGate([
    { id: 'first', verdict: 'ok' },
    { id: 'second', verdict: 'wrong-rows' },
  ], identity, null)).toMatchObject({ ok: false, comparable: false });
});

test('an identity mismatch is non-comparable and fails closed', () => {
  const decision = evaluateRegressionGate([
    { id: 'first', verdict: 'ok' },
    { id: 'second', verdict: 'exec-error' },
  ], { ...identity, fingerprint: 'fixture-b' }, baseline);
  expect(decision).toMatchObject({ ok: false, comparable: false });
  expect(decision.messages[0]).toContain('fixture fingerprint');

  const dialectDecision = evaluateRegressionGate(perfect, {
    ...identity,
    dialect: 'postgres',
  }, baseline);
  expect(dialectDecision).toMatchObject({ ok: true, comparable: false });
  expect(dialectDecision.messages[0]).toContain('dialect');
});

test('a changed case inventory cannot inherit old verdicts', () => {
  const decision = evaluateRegressionGate([
    { id: 'first', verdict: 'ok' },
    { id: 'replacement', verdict: 'wrong-shape' },
  ], identity, baseline);
  expect(decision).toMatchObject({ ok: false, comparable: false });
  expect(decision.messages[0]).toContain('case inventory');
});

test('a comparable previously-passing case cannot regress', () => {
  const decision = evaluateRegressionGate([
    { id: 'first', verdict: 'wrong-rows' },
    { id: 'second', verdict: 'ok' },
  ], identity, baseline);
  expect(decision).toMatchObject({ ok: false, comparable: true });
  expect(decision.messages[0]).toContain('first (wrong-rows)');
});

test('a comparable run passes when its baseline holds', () => {
  expect(evaluateRegressionGate(perfect, identity, baseline)).toEqual({
    ok: true,
    comparable: true,
    messages: ['baseline held (2/2)'],
  });
});

test('a corrupt or internally inconsistent baseline is rejected', () => {
  expect(() => parseBaseline('{')).toThrow('baseline is not valid JSON');
  expect(() => parseBaseline(JSON.stringify({
    ...baseline,
    passed: 1,
  }))).toThrow('baseline.passed does not match baseline.verdicts');
  expect(() => parseBaseline(JSON.stringify({
    ...baseline,
    dialect: 'mongodb',
  }))).toThrow('baseline.dialect is invalid');
});

test('an empty case set cannot pass vacuously', () => {
  expect(() => evaluateRegressionGate([], identity, null)).toThrow(
    'eval case set must not be empty',
  );
});
