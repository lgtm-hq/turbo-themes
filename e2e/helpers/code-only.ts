/**
 * Reduces JavaScript or TypeScript source to its code (#1516), for the
 * entry-point audit's scan of the sample file: comments are removed and
 * the text of string literals, template text and regular-expression
 * literals is blanked, while the expressions inside a template's `${…}`
 * stay code. Line breaks are kept, so line counts do not change.
 *
 * It is a scanner, not a parser: a `/` starts a regular expression where an
 * expression may start (after an operator, an opening bracket, a comma, a
 * keyword such as `return`, or at the start), as in the language.
 */

/** Characters after which a `/` starts a regular expression. */
const BEFORE_REGEX = new Set('(,=:[!&|?{};+-*%<>~^');

/** Keywords after which a `/` starts a regular expression. */
const KEYWORDS_BEFORE_REGEX = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);

/**
 * Keeps only the line breaks of a piece of text.
 *
 * @param text - Any text.
 * @returns Its line breaks.
 */
function blank(text: string): string {
  return text.replace(/[^\n]/g, '');
}

/**
 * Whether a `/` after this code starts a regular expression.
 *
 * @param code - Code emitted so far.
 * @returns True when an expression may start here.
 */
function regexMayStart(code: string): boolean {
  const trimmed = code.trimEnd();
  const last = trimmed.at(-1);
  if (last === undefined || BEFORE_REGEX.has(last)) return true;
  const word = /[A-Za-z_$][\w$]*$/.exec(trimmed)?.[0];
  return word !== undefined && KEYWORDS_BEFORE_REGEX.has(word);
}

/**
 * Where a regular-expression literal that starts at `start` ends.
 *
 * @param source - Source text.
 * @param start - Index of the opening `/`.
 * @returns Index after its flags, or undefined when it is not one.
 */
function regexEnd(source: string, start: number): number | undefined {
  let inClass = false;
  for (let j = start + 1; j < source.length; j += 1) {
    const char = source[j];
    if (char === '\n') return undefined;
    if (char === '\\') {
      j += 1;
    } else if (char === '[') {
      inClass = true;
    } else if (char === ']') {
      inClass = false;
    } else if (char === '/' && !inClass) {
      let end = j + 1;
      while (end < source.length && /[a-z]/i.test(source[end] ?? '')) end += 1;
      return end;
    }
  }
  return undefined;
}

/**
 * Where a quoted string that starts at `start` ends.
 *
 * @param source - Source text.
 * @param start - Index of the opening quote.
 * @returns Index of the closing quote (or the end of the source).
 */
function quotedEnd(source: string, start: number): number {
  const quote = source[start];
  let j = start + 1;
  while (j < source.length && source[j] !== quote) j += source[j] === '\\' ? 2 : 1;
  return j;
}

/**
 * Scans code from `start`, until the end or, inside a template's `${`,
 * until the brace that closes it.
 *
 * @param source - Source text.
 * @param start - Where to start.
 * @param inInterpolation - Stop at the closing brace of `${`.
 * @returns The code and the index where scanning stopped.
 */
function scan(source: string, start: number, inInterpolation: boolean): { code: string; end: number } {
  let code = '';
  let depth = 0;
  let i = start;
  while (i < source.length) {
    const char = source[i] ?? '';
    const next = source[i + 1];
    if (inInterpolation && char === '}' && depth === 0) return { code, end: i };
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    if (char === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
    } else if (char === '/' && next === '*') {
      const close = source.indexOf('*/', i + 2);
      const stop = close === -1 ? source.length : close + 2;
      code += blank(source.slice(i, stop));
      i = stop;
    } else if (char === "'" || char === '"') {
      const close = quotedEnd(source, i);
      code += char + blank(source.slice(i + 1, close)) + char;
      i = close + 1;
    } else if (char === '`') {
      const template = scanTemplate(source, i);
      code += template.code;
      i = template.end;
    } else if (char === '/' && regexMayStart(code) && regexEnd(source, i) !== undefined) {
      code += '/~/';
      i = regexEnd(source, i) ?? i + 1;
    } else {
      code += char;
      i += 1;
    }
  }
  return { code, end: i };
}

/**
 * Scans a template literal: its text is blanked, its `${…}` stays code.
 *
 * @param source - Source text.
 * @param start - Index of the opening backtick.
 * @returns The reduced template and the index after its closing backtick.
 */
function scanTemplate(source: string, start: number): { code: string; end: number } {
  let code = '`';
  let i = start + 1;
  while (i < source.length && source[i] !== '`') {
    if (source[i] === '\\') {
      code += blank(source.slice(i, i + 2));
      i += 2;
    } else if (source[i] === '$' && source[i + 1] === '{') {
      const inner = scan(source, i + 2, true);
      code += `\${${inner.code}}`;
      i = inner.end + 1;
    } else {
      code += blank(source[i] ?? '');
      i += 1;
    }
  }
  return { code: `${code}\``, end: i + 1 };
}

/**
 * Source reduced to its code.
 *
 * @param source - JavaScript or TypeScript source.
 * @returns The code, with the same line breaks.
 */
export function codeOnly(source: string): string {
  return scan(source, 0, false).code;
}
