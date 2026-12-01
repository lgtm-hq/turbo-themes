import { dirname, join, resolve } from 'node:path';

/**
 * Static reading of the processes a JavaScript module launches through
 * `node:child_process`, for the script walker in ./script-graph.ts.
 *
 * Every launch must be resolvable from the source alone: the command (or
 * program and argument list) is a string literal or a module-level constant
 * bound to one, and a `cwd` option is a path the module computes from
 * literals, `import.meta.url` and `path.join` / `resolve` / `dirname`.
 * Anything else throws with the file and line: a command built at run time,
 * a launcher passed around or imported other than by name, Bun's own
 * process API.
 */
export interface Launch {
  line: number;
  /** The command line as a shell would see it. */
  command: string;
  /** Absolute working directory, or undefined to inherit the caller's. */
  cwd: string | undefined;
}

const LAUNCHERS = new Set(['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync']);
const SHELL_LAUNCHERS = new Set(['exec', 'execSync']);
const CHILD_PROCESS = String.raw`['"](?:node:)?child_process['"]`;
const NAMED_IMPORT = new RegExp(String.raw`import\s*\{([^}]*)\}\s*from\s*${CHILD_PROCESS}`, 'g');
const OTHER_IMPORT = new RegExp(
  String.raw`import\s+(?:\*\s+as\s+)?\w+\s+from\s*${CHILD_PROCESS}|require\s*\(\s*${CHILD_PROCESS}\s*\)|import\s*\(\s*${CHILD_PROCESS}`,
);
const BUN_PROCESS = /\bBun\.spawn(?:Sync)?\b|\bfrom\s*['"]bun['"]/;
// Any named import once string contents are blanked: never a call site.
const NAMED_IMPORT_MASKED = /import\s*\{[^}]*\}\s*from\s*['"] *['"]/g;
const CONSTANT = /^(?:export\s+)?const\s+(\w+)\s*=\s*([^;\n]+?);?\s*$/gm;
const CLOSERS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

/** The text inside the bracket at `open`, skipping quoted strings. */
function bracketed(text: string, open: number): string {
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
function topLevel(text: string): string[] {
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
function stringLiteral(expr: string): string | undefined {
  const match = /^'([^'\\]*)'$|^"([^"\\]*)"$|^`([^`\\$]*)`$/.exec(expr.trim());
  return match ? (match[1] ?? match[2] ?? match[3]) : undefined;
}

/** Evaluates literals, known constants, `fileURLToPath(import.meta.url)` and path calls. */
function evaluate(expr: string, file: string, constants: Map<string, string>): string | undefined {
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

function moduleConstants(file: string, text: string): Map<string, string> {
  const constants = new Map<string, string>();
  for (const match of text.matchAll(CONSTANT)) {
    const value = evaluate(match[2], file, constants);
    if (value !== undefined) constants.set(match[1], value);
  }
  return constants;
}

// After these, a `/` starts a regular expression rather than a division.
const BEFORE_REGEX = new Set('(,=:[!&|?{};+-*%<>~^'.split(''));
const BEFORE_REGEX_WORD = /\b(?:return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)$/;

/**
 * The text with comments, string and regular-expression contents and the
 * child_process import blanked (newlines kept), so names are only found
 * where code uses them. Code inside a template's `${...}` stays visible.
 */
function codeOnly(text: string): string {
  const out = text.split('');
  const blank = (from: number, to: number): void => {
    for (let i = from; i < to; i += 1) if (out[i] !== '\n') out[i] = ' ';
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
        blank(i + 1, j);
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
        if (text[j] === '/') blank(i + 1, j);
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
        blank(i, i + 2);
        i += 2;
      } else if (text[i] === '$' && text[i + 1] === '{') {
        i = scanCode(i + 2, true);
      } else {
        blank(i, i + 1);
        i += 1;
      }
    }
    return i + 1;
  };
  scanCode(0, false);
  return out.join('').replace(NAMED_IMPORT_MASKED, (m) => m.replace(/[^\n]/g, ' '));
}

/** Local name → launcher, for every launcher the module imports by name. */
function importedLaunchers(text: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const match of text.matchAll(NAMED_IMPORT)) {
    for (const spec of match[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      const [imported, local = imported] = spec.split(/\s+as\s+/).map((s) => s.trim());
      if (LAUNCHERS.has(imported)) names.set(local, imported);
    }
  }
  return names;
}

/** Every process `file` launches, resolved; throws on any it cannot resolve. */
export function moduleLaunches(file: string, text: string): Launch[] {
  const refuse = (index: number, why: string): never => {
    throw new Error(`${file}:${lineOf(text, index)}: ${why}`);
  };
  const other = OTHER_IMPORT.exec(text);
  if (other) refuse(other.index, 'child_process is used other than through named imports');
  const bun = BUN_PROCESS.exec(text);
  if (bun) refuse(bun.index, "Bun's process API cannot be analysed");

  const constants = moduleConstants(file, text);
  const code = codeOnly(text);
  const launches: Launch[] = [];
  for (const [local, launcher] of importedLaunchers(text)) {
    for (const use of code.matchAll(new RegExp(String.raw`(?<![\w.$])${local}\b`, 'g'))) {
      const open = use.index + local.length + (/^\s*/.exec(code.slice(use.index + local.length))?.[0].length ?? 0);
      if (code[open] !== '(') refuse(use.index, `${local} is used other than by a direct call`);
      const args = topLevel(bracketed(text, open));
      const resolveArg = (arg: string | undefined, what: string): string => {
        const value = arg === undefined ? undefined : evaluate(arg, file, constants);
        return value ?? refuse(use.index, `${launcher} with ${what} that is not a literal: ${arg ?? '(none)'}`);
      };
      let command: string;
      let options: string | undefined;
      if (SHELL_LAUNCHERS.has(launcher)) {
        command = resolveArg(args[0], 'a command');
        options = args[1];
      } else {
        const program = resolveArg(args[0], 'a program');
        const list = args[1]?.startsWith('[') ? topLevel(bracketed(args[1], 0)) : undefined;
        const rest = (list ?? []).map((arg) => resolveArg(arg, 'an argument'));
        command = [program, ...rest].join(' ');
        options = list ? args[2] : args[1];
      }
      let cwd: string | undefined;
      if (options !== undefined) {
        if (!options.startsWith('{')) refuse(use.index, `${launcher} with options that are not an object literal`);
        const property = topLevel(bracketed(options, 0)).find((p) => /^cwd\b/.test(p));
        if (property !== undefined) cwd = resolveArg(property.includes(':') ? property.replace(/^cwd\s*:/, '') : 'cwd', 'a cwd');
      }
      launches.push({ line: lineOf(text, use.index), command, cwd });
    }
  }
  return launches.sort((a, b) => a.line - b.line);
}
