/**
 * A small evaluator for the subset of GitHub Actions expressions used in this
 * repository's job `if:` conditions, so workflow tests can run event fixtures
 * through the real condition text instead of a copy of it.
 *
 * Supported: `${{ }}` wrapping, `!`, `&&`, `||`, `==`, `!=`, parentheses,
 * string/number/boolean/null literals, property paths with `.name`, `[n]` and
 * the `.*` object filter, and the functions `contains`, `startsWith` and
 * `toJSON` (matched case-insensitively, as GitHub does, so `toJson` works).
 * The status functions `success`, `failure`, `cancelled` and `always` are
 * supported when the caller passes `status`; `jobStatus` derives it from a
 * job's `needs`. Anything else throws, so an unsupported condition fails the
 * test rather than being evaluated wrongly.
 *
 * By default a missing property evaluates to `null`. GitHub documents that
 * dereferencing a property that does not exist yields an empty string, which
 * is what a step output that was never set looks like; pass
 * `{ missing: '' }` to evaluate with that rule (for `steps.<id>.outputs.*`).
 */

import { isRecord } from './ci-cache-safety/records';

type Value = unknown;

/** What the status functions see: whether an earlier step failed, and whether the run was cancelled. */
export interface JobStatus {
  failed: boolean;
  cancelled: boolean;
  /**
   * A needed job was skipped or cancelled (a job that hit its timeout ends
   * cancelled). `success()` is then false; `failure()` sees only failed jobs.
   */
  incomplete?: boolean;
}

export interface EvaluateOptions {
  /** Value of a property that does not exist. Default: `undefined` (null). */
  missing?: string;
  /**
   * Enables the status functions. Without it they throw, since a condition
   * that uses one cannot be answered without knowing the job's state.
   */
  status?: JobStatus;
}

const STATUS_FUNCTIONS: Record<string, (status: JobStatus) => boolean> = {
  success: (s) => !s.failed && !s.cancelled && !s.incomplete,
  failure: (s) => s.failed,
  cancelled: (s) => s.cancelled,
  always: () => true,
};

type Token =
  | { kind: 'op'; value: string }
  | { kind: 'str'; value: string }
  | { kind: 'num'; value: number }
  | { kind: 'ident'; value: string };

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    const two = source.slice(i, i + 2);
    if (['&&', '||', '==', '!='].includes(two)) {
      tokens.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }
    if ('!().,[]*'.includes(ch)) {
      tokens.push({ kind: 'op', value: ch });
      i += 1;
      continue;
    }
    if (ch === "'") {
      let value = '';
      i += 1;
      for (;;) {
        if (i >= source.length) throw new Error('unterminated string literal');
        if (source[i] === "'") {
          if (source[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        value += source[i];
        i += 1;
      }
      tokens.push({ kind: 'str', value });
      continue;
    }
    const num = /^\d+/.exec(source.slice(i));
    if (num) {
      tokens.push({ kind: 'num', value: Number(num[0]) });
      i += num[0].length;
      continue;
    }
    const ident = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(source.slice(i));
    if (ident) {
      tokens.push({ kind: 'ident', value: ident[0] });
      i += ident[0].length;
      continue;
    }
    throw new Error(`unsupported character ${JSON.stringify(ch)} in expression`);
  }
  return tokens;
}

/** The body of a `${{ }}`-wrapped expression, or the expression itself (an `if:` may omit the braces). */
function unwrap(expression: string): string {
  const trimmed = expression.trim();
  const inner = /^\$\{\{([\s\S]*)\}\}$/.exec(trimmed);
  return inner ? inner[1] : trimmed;
}

function truthy(value: Value): boolean {
  return !(value === null || value === undefined || value === false || value === 0 || value === '');
}

function kind(value: Value): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * GitHub's `==`: strings compare case-insensitively, objects and arrays only
 * by identity. Operands of different types are coerced to numbers by GitHub
 * (`7 == '7'`, `null == ''` and `false == 0` are all true); this helper does
 * not reimplement that coercion and throws instead, so a condition that
 * relies on it fails the test rather than getting a silently wrong answer.
 */
function equal(a: Value, b: Value): boolean {
  const ka = kind(a);
  const kb = kind(b);
  if (ka !== kb) throw new Error(`unsupported comparison of mixed types (${ka} == ${kb})`);
  if (ka === 'null') return true;
  if (ka === 'string') return (a as string).toLowerCase() === (b as string).toLowerCase();
  return a === b;
}

function toJSON(value: Value): string {
  return JSON.stringify(value === undefined ? null : value, null, 2);
}

const FUNCTIONS: Record<string, (...args: Value[]) => Value> = {
  contains: (haystack, needle) => {
    if (Array.isArray(haystack)) return haystack.some((item) => equal(item, needle));
    return String(haystack ?? '')
      .toLowerCase()
      .includes(String(needle ?? '').toLowerCase());
  },
  startsWith: (text, prefix) =>
    String(text ?? '')
      .toLowerCase()
      .startsWith(String(prefix ?? '').toLowerCase()),
  toJSON: (value) => toJSON(value),
};

// GitHub matches function names case-insensitively (`toJson`, `toJSON`).
const FUNCTIONS_BY_NAME = new Map(Object.entries(FUNCTIONS).map(([name, fn]) => [name.toLowerCase(), fn]));

/** Evaluates `expression` against `context` (e.g. `{ github: { event } }`). */
export function evaluate(
  expression: string,
  context: Record<string, Value>,
  options: EvaluateOptions = {},
): Value {
  const tokens = tokenize(unwrap(expression));
  let pos = 0;

  const peek = (): Token | undefined => tokens[pos];
  const isOp = (value: string): boolean => {
    const t = peek();
    return t !== undefined && t.kind === 'op' && t.value === value;
  };
  const expectOp = (value: string): void => {
    if (!isOp(value)) throw new Error(`expected ${value} at token ${pos}`);
    pos += 1;
  };

  function parseOr(): Value {
    let left = parseAnd();
    while (isOp('||')) {
      pos += 1;
      const right = parseAnd();
      left = truthy(left) ? left : right;
    }
    return left;
  }

  // Precedence, tightest first, as in GitHub: `!`, then `==`/`!=`, then
  // `&&`, then `||`. So `!a == b` is `(!a) == b`.
  function parseAnd(): Value {
    let left = parseComparison();
    while (isOp('&&')) {
      pos += 1;
      const right = parseComparison();
      left = truthy(left) ? right : left;
    }
    return left;
  }

  function parseComparison(): Value {
    const left = parseUnary();
    if (isOp('==') || isOp('!=')) {
      const op = (peek() as Token).value;
      pos += 1;
      const right = parseUnary();
      return op === '==' ? equal(left, right) : !equal(left, right);
    }
    return left;
  }

  function parseUnary(): Value {
    if (isOp('!')) {
      pos += 1;
      return !truthy(parseUnary());
    }
    return parsePrimary();
  }

  function parsePrimary(): Value {
    const t = peek();
    if (t === undefined) throw new Error('unexpected end of expression');
    if (t.kind === 'op' && t.value === '(') {
      pos += 1;
      const value = parseOr();
      expectOp(')');
      return value;
    }
    if (t.kind === 'str' || t.kind === 'num') {
      pos += 1;
      return t.value;
    }
    if (t.kind !== 'ident') throw new Error(`unexpected token ${t.value}`);
    pos += 1;
    if (t.value === 'true') return true;
    if (t.value === 'false') return false;
    if (t.value === 'null') return null;
    if (isOp('(')) {
      const statusFn = STATUS_FUNCTIONS[t.value];
      if (statusFn) {
        if (!options.status) throw new Error(`${t.value}() needs the status option`);
        pos += 1;
        expectOp(')');
        return statusFn(options.status);
      }
      const fn = FUNCTIONS_BY_NAME.get(t.value.toLowerCase());
      if (!fn) throw new Error(`unsupported function ${t.value}`);
      pos += 1;
      const args: Value[] = [];
      if (!isOp(')')) {
        args.push(parseOr());
        while (isOp(',')) {
          pos += 1;
          args.push(parseOr());
        }
      }
      expectOp(')');
      return fn(...args);
    }
    const orMissing = (v: Value): Value => (v === undefined && options.missing !== undefined ? options.missing : v);
    let value: Value = orMissing(context[t.value]);
    let projected = false;
    const step = (v: Value, key: string | number): Value =>
      orMissing(v !== null && typeof v === 'object' ? (v as Record<string, Value>)[key] : undefined);
    for (;;) {
      if (isOp('.')) {
        pos += 1;
        if (isOp('*')) {
          pos += 1;
          value = Array.isArray(value) ? value : value && typeof value === 'object' ? Object.values(value) : [];
          projected = true;
          continue;
        }
        const name = peek();
        if (name === undefined || name.kind !== 'ident') throw new Error('expected property name');
        pos += 1;
        value = projected
          ? (value as Value[]).map((item) => step(item, name.value)).filter((v) => v !== undefined)
          : step(value, name.value);
        continue;
      }
      if (isOp('[')) {
        pos += 1;
        const index = parsePrimary();
        expectOp(']');
        value = step(value, index as string | number);
        continue;
      }
      break;
    }
    return value;
  }

  const result = parseOr();
  if (pos !== tokens.length) throw new Error(`unexpected trailing token at ${pos}`);
  return result;
}

/** Whether an expression calls a status function, which turns off GitHub's implicit `success() &&`. */
function callsStatusFunction(expression: string): boolean {
  const tokens = tokenize(unwrap(expression));
  return tokens.some((t, i) => {
    const next = tokens[i + 1];
    return t.kind === 'ident' && t.value in STATUS_FUNCTIONS && next?.kind === 'op' && next.value === '(';
  });
}

/**
 * Whether a job or step `if:` condition passes; an absent condition always
 * runs. With `status`, GitHub's rule applies: a condition that calls no
 * status function runs only while `success()` holds.
 */
export function jobRuns(
  condition: string | undefined,
  context: Record<string, Value>,
  options: EvaluateOptions = {},
): boolean {
  const { status } = options;
  if (status && (condition === undefined || !callsStatusFunction(condition))) {
    if (!STATUS_FUNCTIONS.success(status)) return false;
  }
  if (condition === undefined) return true;
  return truthy(evaluate(condition, context, options));
}

/** Renders a string with embedded `${{ }}` expressions, as Actions does for `env` and `with` values. */
export function render(template: string, context: Record<string, Value>, options: EvaluateOptions = {}): string {
  return template.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expression: string) => {
    const value = evaluate(expression, context, options);
    return value === null || value === undefined ? '' : String(value);
  });
}

/**
 * The status a job's `if:` sees, from the results of the jobs it needs: a
 * job-level `success()` holds only when every needed job succeeded and the
 * run was not cancelled. Pass it as the `status` option of `jobRuns`.
 */
export function jobStatus(needs: Record<string, unknown>, runCancelled = false): JobStatus {
  const results = Object.values(needs).map((need) =>
    need !== null && typeof need === 'object' ? (need as Record<string, unknown>).result : undefined,
  );
  return {
    failed: results.includes('failure'),
    cancelled: runCancelled,
    incomplete: results.some((r) => r !== 'success' && r !== 'failure'),
  };
}

/**
 * Turns flat keys such as `steps.create_pr.outcome` into the nested context
 * the evaluator reads, so fixture tables list only what is set.
 */
export function stepsContext(flat: Record<string, string>): Record<string, Value> {
  const root: Record<string, Value> = {};
  for (const [path, value] of Object.entries(flat)) {
    const keys = path.split('.');
    const last = keys.pop();
    if (last === undefined || [...keys, last].includes('')) throw new Error(`empty context path segment: "${path}"`);
    let node = root;
    for (const key of keys) {
      const next = node[key];
      if (isRecord(next)) {
        node = next;
      } else if (next === undefined) {
        const created: Record<string, Value> = {};
        node[key] = created;
        node = created;
      } else {
        throw new Error(`conflicting context path: "${path}"`);
      }
    }
    if (node[last] !== undefined) throw new Error(`conflicting context path: "${path}"`);
    node[last] = value;
  }
  return root;
}
