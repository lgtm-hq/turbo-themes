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

// Context names are case-insensitive. For `needs`, `.result` after a job
// reads only its conclusion; every other named form may carry its outputs.
const RESULT_ONLY = /^\s*\.\s*result(?![\w-])/i;
const STRING_LITERAL = /'(?:[^']|'')*'/g;

/** A context whose properties the detector reads by name: job ids for `needs`, secret names for `secrets`. */
export type Context = 'needs' | 'secrets';

/** The names a value reads from a context, lower-cased, and the reads that name none. */
export interface References {
  ids: Set<string>;
  /** Each read that names no property (`toJSON(ctx)`, `ctx.*`, `ctx[expr]`), as `${{ ... }}`. */
  dynamic: string[];
  /**
   * Each expression with no closing `}}`, as `${{ ...`. Whether it reads the
   * context cannot be told, so callers treat it as a read that names nothing.
   */
  undelimited: string[];
}

/** The reason given for an expression with no closing `}}`. */
export const undelimitedReason = (expr: string): string => `cannot find the closing }} of ${expr}`;

/** Literal patterns for each context: `ctx.name`, `ctx['name']`, `ctx.*`, and the context name itself. */
const CONTEXT_PATTERNS: Record<Context, { dot: RegExp; bracket: RegExp; all: RegExp; name: RegExp }> = {
  needs: {
    dot: /^needs\s*\.\s*([A-Za-z_][\w-]*)/i,
    bracket: /^needs\s*\[\s*'((?:[^']|'')*)'\s*\]/i,
    all: /^needs\s*\.\s*\*/i,
    name: /(?<![\w.-])needs\b/gi,
  },
  secrets: {
    dot: /^secrets\s*\.\s*([A-Za-z_][\w-]*)/i,
    bracket: /^secrets\s*\[\s*'((?:[^']|'')*)'\s*\]/i,
    all: /^secrets\s*\.\s*\*/i,
    name: /(?<![\w.-])secrets\b/gi,
  },
};

/**
 * The properties of `context` that any expression in `value` reads, by dot
 * (`ctx.name`) or bracket (`ctx['name']`) access, and the reads that name no
 * property. For `needs`, a read of only `.result` is not counted.
 */
export function contextReferences(value: unknown, context: Context): References {
  const { dot, bracket, all, name } = CONTEXT_PATTERNS[context];
  const ids = new Set<string>();
  const dynamic: string[] = [];
  const undelimited: string[] = [];
  for (const { text: expr, terminated } of expressionsOf(value)) {
    if (!terminated) {
      undelimited.push(`\${{ ${expr.trim()}`);
      continue;
    }
    // Blank out string literals, keeping offsets, so `'needs'` is not a reference.
    const code = expr.replace(STRING_LITERAL, (lit) => `'${' '.repeat(lit.length - 2)}'`);
    for (const m of code.matchAll(name)) {
      const at = code.slice(m.index);
      const byDot = at.match(dot);
      const byBracket = expr.slice(m.index).match(bracket);
      const match = byDot ?? at.match(all) ?? byBracket;
      if (context === 'needs' && match && RESULT_ONLY.test(at.slice(match[0].length))) continue;
      if (byDot) ids.add(byDot[1].toLowerCase());
      else if (byBracket) ids.add(byBracket[1].replace(/''/g, "'").toLowerCase());
      else dynamic.push(`\${{ ${expr.trim()} }}`);
    }
  }
  return { ids, dynamic, undelimited };
}

/** The jobs whose outputs a job may read, and the `needs` reads that name no job. */
export const needsReferences = (job: unknown): References => contextReferences(job, 'needs');
