export type EvalVerdict =
  | 'ok'
  | 'extra-cols'
  | 'wrong-rows'
  | 'exec-error'
  | 'wrong-shape'
  | 'gen-error'
  | 'workflow-error';

export interface EvalResult {
  readonly id: string;
  readonly verdict: EvalVerdict;
}

export interface EvalIdentity {
  readonly casesVersion: number;
  readonly fingerprint: string;
  readonly provider: string;
  readonly model: string;
  readonly dialect: 'sqlite' | 'postgres' | 'mysql';
}

export interface EvalBaseline extends EvalIdentity {
  readonly passed: number;
  readonly total: number;
  readonly verdicts: Readonly<Record<string, EvalVerdict>>;
}

export interface GateDecision {
  readonly ok: boolean;
  readonly comparable: boolean;
  readonly messages: readonly string[];
}

const VERDICTS: ReadonlySet<string> = new Set<EvalVerdict>([
  'ok',
  'extra-cols',
  'wrong-rows',
  'exec-error',
  'wrong-shape',
  'gen-error',
  'workflow-error',
]);

export const isPassingVerdict = (verdict: EvalVerdict): boolean =>
  verdict === 'ok' || verdict === 'extra-cols';

const recordOf = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;

/** Parse and validate the checked-in baseline before it can influence a gate. */
export const parseBaseline = (text: string): EvalBaseline => {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch (cause) {
    throw new Error('baseline is not valid JSON', { cause });
  }
  const raw = recordOf(decoded);
  if (!raw) throw new Error('baseline must be an object');

  const integer = (key: 'casesVersion' | 'passed' | 'total'): number => {
    const value = raw[key];
    if (!Number.isInteger(value) || (value as number) < 0) {
      throw new Error(`baseline.${key} must be a non-negative integer`);
    }
    return value as number;
  };
  const string = (key: 'fingerprint' | 'provider' | 'model'): string => {
    const value = raw[key];
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error(`baseline.${key} must be a non-empty string`);
    }
    return value;
  };

  const verdictValues = recordOf(raw.verdicts);
  if (!verdictValues) throw new Error('baseline.verdicts must be an object');
  const verdicts: Record<string, EvalVerdict> = {};
  for (const [id, value] of Object.entries(verdictValues)) {
    if (id.length === 0 || typeof value !== 'string' || !VERDICTS.has(value)) {
      throw new Error(`baseline.verdicts.${id || '<empty>'} is invalid`);
    }
    verdicts[id] = value as EvalVerdict;
  }
  const dialect = raw.dialect;
  if (dialect !== 'sqlite' && dialect !== 'postgres' && dialect !== 'mysql') {
    throw new Error('baseline.dialect is invalid');
  }

  const baseline: EvalBaseline = {
    casesVersion: integer('casesVersion'),
    fingerprint: string('fingerprint'),
    provider: string('provider'),
    model: string('model'),
    dialect,
    passed: integer('passed'),
    total: integer('total'),
    verdicts,
  };
  const recordedPassed = Object.values(verdicts).filter(isPassingVerdict).length;
  if (Object.keys(verdicts).length !== baseline.total) {
    throw new Error('baseline.total does not match baseline.verdicts');
  }
  if (recordedPassed !== baseline.passed || baseline.passed > baseline.total) {
    throw new Error('baseline.passed does not match baseline.verdicts');
  }
  return baseline;
};

const sameIds = (results: readonly EvalResult[], baseline: EvalBaseline): boolean => {
  const current = results.map((result) => result.id).sort();
  const recorded = Object.keys(baseline.verdicts).sort();
  return current.length === recorded.length
    && current.every((id, index) => id === recorded[index]);
};

/** Compare like-for-like runs. Without a valid comparable baseline, the only
 *  safe release decision is a perfect current run. */
export const evaluateRegressionGate = (
  results: readonly EvalResult[],
  identity: EvalIdentity,
  baseline: EvalBaseline | null,
): GateDecision => {
  if (results.length === 0) throw new Error('eval case set must not be empty');
  const ids = new Set<string>();
  for (const result of results) {
    if (ids.has(result.id)) throw new Error(`duplicate eval case id: ${result.id}`);
    ids.add(result.id);
  }
  const passed = results.filter((result) => isPassingVerdict(result.verdict)).length;
  const perfect = passed === results.length;

  const mismatch: string[] = [];
  if (!baseline) {
    mismatch.push('no baseline');
  } else {
    if (baseline.casesVersion !== identity.casesVersion) mismatch.push('case version');
    if (baseline.fingerprint !== identity.fingerprint) mismatch.push('fixture fingerprint');
    if (baseline.provider !== identity.provider) mismatch.push('provider');
    if (baseline.model !== identity.model) mismatch.push('model');
    if (baseline.dialect !== identity.dialect) mismatch.push('dialect');
    if (baseline.total !== results.length || !sameIds(results, baseline)) {
      mismatch.push('case inventory');
    }
  }

  if (!baseline || mismatch.length > 0) {
    return {
      ok: perfect,
      comparable: false,
      messages: [
        `no comparable baseline (${mismatch.join(', ')}); current run must pass every case: ${passed}/${results.length}`,
      ],
    };
  }

  const regressed = results.filter((result) => {
    const recorded = baseline.verdicts[result.id];
    return recorded !== undefined
      && isPassingVerdict(recorded)
      && !isPassingVerdict(result.verdict);
  });
  const overallDown = passed < baseline.passed;
  if (regressed.length === 0 && !overallDown) {
    return {
      ok: true,
      comparable: true,
      messages: [`baseline held (${passed}/${results.length})`],
    };
  }

  const messages = regressed.length > 0
    ? [`regressed cases: ${regressed.map((result) => `${result.id} (${result.verdict})`).join(', ')}`]
    : [];
  if (overallDown) {
    messages.push(`overall score dropped: ${baseline.passed}/${baseline.total} -> ${passed}/${results.length}`);
  }
  return { ok: false, comparable: true, messages };
};
