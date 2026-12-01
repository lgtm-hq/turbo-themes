import { dirname, join, resolve } from 'node:path';

/**
 * Reading JavaScript and TypeScript source without running it, for the
 * release hook's module analysis (./module-analysis.ts): a lexer that blanks
 * comments, strings and regular expressions while keeping offsets, bracket
 * and argument splitting, string literals, and the evaluation of the path
 * expressions modules build from `import.meta.url`.
 */

const CONSTANT = /^(?:export\s+)?const\s+(\w+)\s*=\s*([^;\n]+?);?\s*$/gm;
const CLOSERS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

export function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

/** The text inside the bracket at `open`, skipping quoted strings. */
export function bracketed(text: string, open: number): string {
  const stack = [CLOSERS[text[open]]];
  let quote = '';
  for (let i = open + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
    } else if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (CLOSERS[ch]) {
      stack.push(CLOSERS[ch]);
    } else if (ch === stack[stack.length - 1]) {
      stack.pop();
      if (stack.length === 0) return text.slice(open + 1, i);
    }
  }
  throw new Error(`unbalanced ${text[open]} at offset ${open}`);
}

/** Splits at commas outside brackets and strings; drops a trailing empty part. */
export function topLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
    } else if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (CLOSERS[ch]) depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.filter((part, i) => part !== '' || i < parts.length - 1);
}

/** The value of a string literal with no interpolation, else undefined. */
export function stringLiteral(expr: string): string | undefined {
  const match = /^'([^'\\]*)'$|^"([^"\\]*)"$|^`([^`\\$]*)`$/.exec(expr.trim());
  return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
}

/** Evaluates literals, known constants, `fileURLToPath(import.meta.url)` and path calls. */
export function evaluate(expr: string, file: string, constants: Map<string, string>): string | undefined {
  const e = expr.trim();
  const literal = stringLiteral(e);
  if (literal !== undefined) return literal;
  if (/^\w+$/.test(e)) return constants.get(e);
  if (/^fileURLToPath\(\s*import\.meta\.url\s*\)$/.test(e)) return file;
  const call = /^(?:path\.)?(dirname|join|resolve)\(([\s\S]*)\)$/.exec(e);
  if (!call) return undefined;
  const args = topLevel(call[2]).map((arg) => evaluate(arg, file, constants));
  if (args.length === 0 || args.some((arg) => arg === undefined)) return undefined;
  const values = args as string[];
  if (call[1] === 'dirname') return values.length === 1 ? dirname(values[0]) : undefined;
  return call[1] === 'join' ? join(...values) : resolve(...values);
}

const IDENTIFIERS = /[A-Za-z_$][\w$]*/g;
// Binding sites, each capturing the text that holds the bound names.
const BINDINGS = [
  /\b(?:const|let|var)\b([^=;]*?)(?==|;|\bof\b|\bin\b)/g, // declarators, destructuring included
  /\bcatch\s*\(([^()]*)\)/g,
  /\bimport\s+(?:type\s+)?([^'"`;]*?)\bfrom\b/g,
];
// Parameter lists, found by their head and closed at the matching parenthesis
// (so a list may nest parentheses to any depth: `cb = g(h())`, `cb: () => void`).
// A function head opens the list; a method head (a name, not if/for/while/...)
// opens it when a body follows; any parenthesised group followed by `=>` is one.
const FUNCTION_HEAD = /\bfunction\b[^(]*\(/g;
const METHOD_HEAD = /(?<![\w.$])(?!(?:if|for|while|switch|catch|with|return|function)\b)[A-Za-z_$][\w$]*\s*\(/g;
const METHOD_BODY = /\s*(?::[^{=;]*)?\{/y;
const ARROW = /\s*(?::[^=;{]*)?=>/y;
const SINGLE_ARROW_PARAMETER = /(?<![\w.$])([A-Za-z_$][\w$]*)\s*=>/g;

/** The offset of the matching `)` for each `(` in code (strings and comments blanked). */
function closingParentheses(code: string): Map<number, number> {
  const closes = new Map<number, number>();
  const open: number[] = [];
  for (let i = 0; i < code.length; i += 1) {
    if (code[i] === '(') open.push(i);
    else if (code[i] === ')' && open.length > 0) closes.set(open.pop() as number, i);
  }
  return closes;
}

const followedBy = (pattern: RegExp, code: string, at: number): boolean => {
  pattern.lastIndex = at;
  return pattern.test(code);
};

/** The text of every parameter list in code. */
function parameterLists(code: string): string[] {
  const closes = closingParentheses(code);
  const lists: string[] = [];
  const add = (open: number, accept: (close: number) => boolean): void => {
    const close = closes.get(open);
    if (close !== undefined && accept(close)) lists.push(code.slice(open + 1, close));
  };
  for (const m of code.matchAll(FUNCTION_HEAD)) add(m.index + m[0].length - 1, () => true);
  for (const m of code.matchAll(METHOD_HEAD)) add(m.index + m[0].length - 1, (close) => followedBy(METHOD_BODY, code, close + 1));
  for (const open of closes.keys()) add(open, (close) => followedBy(ARROW, code, close + 1));
  for (const m of code.matchAll(SINGLE_ARROW_PARAMETER)) lists.push(m[1]);
  return lists;
}
const ASSIGNMENT = /(?<![\w.$])([A-Za-z_$][\w$]*)\s*=(?![=>])/g;

/** How often each name is bound, by binding sites and by plain assignments. */
function bindingCounts(code: string): { bound: Map<string, number>; assigned: Map<string, number>; parameters: Set<string> } {
  const tally = (map: Map<string, number>, names: Iterable<string>): void => {
    for (const name of names) map.set(name, (map.get(name) ?? 0) + 1);
  };
  const namesIn = (source: string): string[] => source.match(IDENTIFIERS) ?? [];
  const bound = new Map<string, number>();
  for (const pattern of BINDINGS) for (const m of code.matchAll(pattern)) tally(bound, namesIn(m[1]));
  const assigned = new Map<string, number>();
  tally(assigned, [...code.matchAll(ASSIGNMENT)].map((m) => m[1]));
  const parameters = new Set(parameterLists(code).flatMap(namesIn));
  return { bound, assigned, parameters };
}

/**
 * Module-level `const` bindings the evaluator can resolve. A name bound more
 * than once (a local, destructured, imported, caught or parameter binding
 * shadowing it, or a reassignment) is left out before anything is evaluated,
 * so a launch using it, or a constant derived from it, is refused instead of
 * resolved to the wrong binding.
 */
export function moduleConstants(file: string, text: string, code: string): Map<string, string> {
  const { bound, assigned, parameters } = bindingCounts(code);
  const shadowed = (name: string): boolean =>
    (bound.get(name) ?? 0) > 1 || (assigned.get(name) ?? 0) > 1 || parameters.has(name);
  const constants = new Map<string, string>();
  for (const match of text.matchAll(CONSTANT)) {
    // A declaration inside a string or template (generated source) is blanked
    // in `code`, so its head no longer reads there.
    const head = match[0].slice(0, match[0].indexOf('='));
    if (code.slice(match.index, match.index + head.length) !== head || shadowed(match[1])) continue;
    const value = evaluate(match[2], file, constants);
    if (value !== undefined) constants.set(match[1], value);
  }
  return constants;
}

// After these, a `/` starts a regular expression rather than a division.
const BEFORE_REGEX = new Set('(,=:[!&|?{};+-*%<>~^'.split(''));
const BEFORE_REGEX_WORD = /\b(?:return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)$/;

/**
 * The text with comments blanked (newlines and offsets kept). Unless
 * `keepStrings`, string, template and regular-expression contents are
 * blanked too (their delimiters stay), so names are only found where code
 * uses them; code inside a template's `${...}` stays visible either way.
 */
export function codeOnly(text: string, keepStrings = false): string {
  const out = text.split('');
  const blank = (from: number, to: number): void => {
    for (let i = from; i < to; i += 1) if (out[i] !== '\n') out[i] = ' ';
  };
  const blankLiteral = (from: number, to: number): void => {
    if (!keepStrings) blank(from, to);
  };
  const regexMayStart = (at: number): boolean => {
    const before = out.slice(0, at).join('').trimEnd();
    return before === '' || BEFORE_REGEX.has(before[before.length - 1]) || BEFORE_REGEX_WORD.test(before);
  };
  // Scans code from `start`; inside a template expression it returns after the closing brace.
  const scanCode = (start: number, inExpression: boolean): number => {
    let depth = 0;
    let i = start;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '/' && text[i + 1] === '/') {
        const end = text.indexOf('\n', i);
        blank(i, end === -1 ? text.length : end);
        i = end === -1 ? text.length : end;
      } else if (ch === '/' && text[i + 1] === '*') {
        const end = text.indexOf('*/', i + 2);
        blank(i, end === -1 ? text.length : end + 2);
        i = end === -1 ? text.length : end + 2;
      } else if (ch === "'" || ch === '"') {
        let j = i + 1;
        while (j < text.length && text[j] !== ch && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
        blankLiteral(i + 1, j);
        i = j + 1;
      } else if (ch === '`') {
        i = scanTemplate(i + 1);
      } else if (ch === '/' && regexMayStart(i)) {
        let j = i + 1;
        let inClass = false;
        while (j < text.length && text[j] !== '\n' && (inClass || text[j] !== '/')) {
          if (text[j] === '\\') j += 1;
          else if (text[j] === '[') inClass = true;
          else if (text[j] === ']') inClass = false;
          j += 1;
        }
        if (text[j] === '/') blankLiteral(i + 1, j);
        i = j + 1;
      } else {
        if (ch === '{') depth += 1;
        if (ch === '}') {
          if (inExpression && depth === 0) return i + 1;
          depth -= 1;
        }
        i += 1;
      }
    }
    return i;
  };
  // Scans template text from `start`, blanking it, up to the closing backtick.
  const scanTemplate = (start: number): number => {
    let i = start;
    while (i < text.length && text[i] !== '`') {
      if (text[i] === '\\') {
        blankLiteral(i, i + 2);
        i += 2;
      } else if (text[i] === '$' && text[i + 1] === '{') {
        i = scanCode(i + 2, true);
      } else {
        blankLiteral(i, i + 1);
        i += 1;
      }
    }
    return i + 1;
  };
  scanCode(0, false);
  return out.join('');
}
