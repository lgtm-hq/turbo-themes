// GitHub Actions expression reading for the cache-safety detector: finding
// `${{ }}` bodies, the `needs` references in them (issue #1499), and the
// `inputs.X == 'v'` conditions local composites use.

export const isExpr = (v: unknown): boolean => typeof v === 'string' && v.includes('${{');

/**
 * Evaluate the expression subset used by local composites:
 * `inputs.X == 'v'`, `inputs.X != 'v'`, joined by `||` or `&&` (no parentheses).
 * Returns undefined for anything else or for an unknown input.
 */
export function evalCondition(expr: string, inputs: Record<string, string | undefined>): boolean | undefined {
  const body = expr.trim().replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '');
  if (body.includes('(')) return undefined;
  const or = body.split('||').map((part) =>
    part.split('&&').map((atom): boolean | undefined => {
      const m = atom.trim().match(/^inputs\.([\w-]+)\s*(==|!=)\s*'([^']*)'$/);
      if (!m) return undefined;
      const value = inputs[m[1]];
      if (value === undefined) return undefined;
      return m[2] === '==' ? value === m[3] : value !== m[3];
    }),
  );
  const and = or.map((atoms) => (atoms.includes(false) ? false : atoms.includes(undefined) ? undefined : true));
  return and.includes(true) ? true : and.includes(undefined) ? undefined : false;
}

/** Resolve a composite `with:` value: a lone `${{ ... }}` becomes its evaluated boolean when known. */
export function resolveValue(v: unknown, inputs: Record<string, string | undefined>): unknown {
  if (typeof v !== 'string' || !isExpr(v)) return v;
  if (!/^\s*\$\{\{[^}]*\}\}\s*$/.test(v)) return v;
  const result = evalCondition(v, inputs);
  return result === undefined ? v : result;
}

/** An expression and whether its end was found. */
export interface Expression {
  text: string;
  terminated: boolean;
}

/**
 * The `${{ ... }}` bodies of a string. Each ends at the first `}}` outside a
 * single-quoted literal (`''` escapes a quote inside one); one with no end
 * runs to the end of the string and is marked unterminated.
 */
export function wrappedExpressions(s: string): Expression[] {
  const out: Expression[] = [];
  let start = s.indexOf('${{');
  while (start !== -1) {
    let inString = false;
    let end = -1;
    for (let j = start + 3; j < s.length; j++) {
      const c = s[j];
      if (inString) {
        if (c === "'" && s[j + 1] === "'") j++;
        else if (c === "'") inString = false;
      } else if (c === "'") {
        inString = true;
      } else if (c === '}' && s[j + 1] === '}') {
        end = j;
        break;
      }
    }
    if (end === -1) {
      out.push({ text: s.slice(start + 3), terminated: false });
      break;
    }
    out.push({ text: s.slice(start + 3, end), terminated: true });
    start = s.indexOf('${{', end + 2);
  }
  return out;
}

/** Every expression in a job: `${{ ... }}` bodies, and `if:` values, which may omit the braces. */
function expressionsOf(value: unknown, key = ''): Expression[] {
  if (typeof value === 'string') {
    const wrapped = wrappedExpressions(value);
    return wrapped.length === 0 && key === 'if' ? [{ text: value, terminated: true }] : wrapped;
  }
  if (Array.isArray(value)) return value.flatMap((v) => expressionsOf(v));
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => expressionsOf(v, k));
  return [];
}

// Context names are case-insensitive. `.result` after a job reads only its
// conclusion; every other named form may carry its outputs.
const NEEDS_DOT = /^needs\s*\.\s*([A-Za-z_][\w-]*)/i;
const NEEDS_BRACKET = /^needs\s*\[\s*'((?:[^']|'')*)'\s*\]/i;
const NEEDS_ALL = /^needs\s*\.\s*\*/i;
const RESULT_ONLY = /^\s*\.\s*result(?![\w-])/i;
const STRING_LITERAL = /'(?:[^']|'')*'/g;

/**
 * The jobs whose outputs a job may read, by lower-cased id, and the forms
 * that name no job (`toJSON(needs)`, `needs.*.outputs`, `needs[matrix.job]`,
 * an unterminated expression), each written as `${{ ... }}`.
 */
export function needsReferences(job: unknown): { ids: Set<string>; dynamic: string[] } {
  const ids = new Set<string>();
  const dynamic: string[] = [];
  for (const { text: expr, terminated } of expressionsOf(job)) {
    if (!terminated) {
      dynamic.push(`\${{ ${expr.trim()} (no closing }})`);
      continue;
    }
    // Blank out string literals, keeping offsets, so `'needs'` is not a reference.
    const code = expr.replace(STRING_LITERAL, (s) => `'${' '.repeat(s.length - 2)}'`);
    for (const m of code.matchAll(/(?<![\w.-])needs\b/gi)) {
      const at = code.slice(m.index);
      const dot = at.match(NEEDS_DOT);
      const all = at.match(NEEDS_ALL);
      const bracket = expr.slice(m.index).match(NEEDS_BRACKET);
      const match = dot ?? all ?? bracket;
      if (match && RESULT_ONLY.test(at.slice(match[0].length))) continue;
      if (dot) ids.add(dot[1].toLowerCase());
      else if (bracket) ids.add(bracket[1].replace(/''/g, "'").toLowerCase());
      else dynamic.push(`\${{ ${expr.trim()} }}`);
    }
  }
  return { ids, dynamic };
}
