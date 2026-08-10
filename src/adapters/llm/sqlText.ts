/**
 * Normalise the SQL text a provider hands back. Models return something that is
 * *mostly* SQL: fenced in markdown despite being told not to, or with the
 * promised explanation appended to the statement itself —
 * `SELECT …; ASSUMPTION: I assumed …` — which reaches the editor as a draft that
 * fails on its first run. Shared by every provider adapter (like `prompt.ts`);
 * the model's separate `explanation` field is untouched.
 *
 * Legitimate multi-statement output survives: only a trailing chunk that cannot
 * open a statement is dropped.
 */

const FENCED = /```(?:sql)?\s*([\s\S]*?)```/i;

/** Keywords a *following* statement may open with. Anything else after a
 *  top-level `;` is prose the model appended, not more SQL. */
const NEXT_STATEMENT =
  /^(select|insert|update|delete|create|drop|alter|truncate|with|begin|start|commit|rollback|savepoint|explain|analyze|vacuum|pragma|set|grant|revoke|comment|call|do|refresh|copy|merge)\b/i;

/** Offsets of the `;` that actually terminate statements — those inside a quoted
 *  literal or a line comment are text, not boundaries. */
const statementBreaks = (s: string): number[] => {
  const out: number[] = [];
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote !== null) {
      if (ch === quote) {
        if (s[i + 1] === quote) i++; // doubled delimiter escapes itself
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '-' && s[i + 1] === '-') {
      while (i < s.length && s[i] !== '\n') i++;
    } else if (ch === ';') out.push(i);
  }
  return out;
};

export const cleanGeneratedSql = (raw: string): string => {
  const fenced = FENCED.exec(raw);
  const s = (fenced?.[1] ?? raw).trim();
  for (const i of statementBreaks(s)) {
    const rest = s.slice(i + 1).trim();
    if (rest !== '' && !NEXT_STATEMENT.test(rest)) return s.slice(0, i + 1).trim();
  }
  return s;
};
