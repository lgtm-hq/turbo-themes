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
// Every mention of the module; each must sit inside a named import.
const CHILD_PROCESS_MENTION = new RegExp(CHILD_PROCESS, 'g');
// Any use of Bun's runtime object or module: its process APIs cannot be analysed.
const BUN_PROCESS = /\bBun\s*\.|\bfrom\s*['"]bun['"]|\bimport\s*\(\s*['"]bun['"]/;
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

/**
 * Module-level `const` bindings the evaluator can resolve. A name declared
 * more than once (a local or parameter shadowing it, or a reassignment) is
 * left out, so a launch using it is refused instead of resolved to the
 * wrong binding.
 */
function moduleConstants(file: string, text: string, code: string): Map<string, string> {
  const constants = new Map<string, string>();
  for (const match of text.matchAll(CONSTANT)) {
    // A declaration inside a string or template (generated source) is blanked
    // in `code`, so its head no longer reads there.
    const head = match[0].slice(0, match[0].indexOf('='));
    if (code.slice(match.index, match.index + head.length) !== head) continue;
    const value = evaluate(match[2], file, constants);
    if (value !== undefined) constants.set(match[1], value);
  }
  const count = (pattern: RegExp): number => code.match(pattern)?.length ?? 0;
  for (const name of constants.keys()) {
    const declarations = count(new RegExp(String.raw`\b(?:const|let|var)\s+${name}\b`, 'g'));
    const assignments = count(new RegExp(String.raw`(?<![\w.$])${name}\s*=(?![=>])`, 'g'));
    const parameters = [...code.matchAll(/\(([^()]*)\)\s*(?:=>|\{)/g)].filter((m) =>
      new RegExp(String.raw`\b${name}\b`).test(m[1]),
    ).length;
    if (declarations > 1 || assignments > declarations || parameters > 0) constants.delete(name);
  }
  return constants;
}

// After these, a `/` starts a regular expression rather than a division.
const BEFORE_REGEX = new Set('(,=:[!&|?{};+-*%<>~^'.split(''));
const BEFORE_REGEX_WORD = /\b(?:return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await)$/;

/**
 * The text with comments blanked (newlines and offsets kept). Unless
 * `keepStrings`, string, template and regular-expression contents and the
 * named imports are blanked too, so names are only found where code uses
 * them; code inside a template's `${...}` stays visible either way.
 */
function codeOnly(text: string, keepStrings = false): string {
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
  const masked = out.join('');
  return keepStrings ? masked : masked.replace(NAMED_IMPORT_MASKED, (m) => m.replace(/[^\n]/g, ' '));
}

/** The named child_process imports: local name, imported name and offset. */
function childProcessImports(prose: string): { local: string; imported: string; index: number }[] {
  const imports: { local: string; imported: string; index: number }[] = [];
  for (const match of prose.matchAll(NAMED_IMPORT)) {
    for (const spec of match[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      if (spec.startsWith('type ')) continue; // erased at compile time
      const [imported, local = imported] = spec.split(/\s+as\s+/).map((s) => s.trim());
      imports.push({ local, imported, index: match.index });
    }
  }
  return imports;
}

/** Every process `file` launches, resolved; throws on any it cannot resolve. */
export function moduleLaunches(file: string, text: string): Launch[] {
  const refuse = (index: number, why: string): never => {
    throw new Error(`${file}:${lineOf(text, index)}: ${why}`);
  };
  // Comments blanked, strings kept: what the refusals and argument parsing read.
  const prose = codeOnly(text, true);
  const namedSpans = [...prose.matchAll(NAMED_IMPORT)].map((m) => [m.index, m.index + m[0].length]);
  for (const mention of prose.matchAll(CHILD_PROCESS_MENTION)) {
    if (!namedSpans.some(([from, to]) => mention.index >= from && mention.index < to)) {
      refuse(mention.index, 'child_process is used other than through named imports');
    }
  }
  const bun = BUN_PROCESS.exec(prose);
  if (bun) refuse(bun.index, "Bun's process API cannot be analysed");
  const imports = childProcessImports(prose);
  for (const { imported, index } of imports) {
    if (!LAUNCHERS.has(imported)) refuse(index, `child_process ${imported} cannot be analysed`);
  }

  const code = codeOnly(text);
  const constants = moduleConstants(file, text, code);
  const launches: Launch[] = [];
  for (const { local, imported: launcher } of imports) {
    for (const use of code.matchAll(new RegExp(String.raw`(?<![\w.$])${local}\b`, 'g'))) {
      const open = use.index + local.length + (/^\s*/.exec(code.slice(use.index + local.length))?.[0].length ?? 0);
      if (code[open] !== '(') refuse(use.index, `${local} is used other than by a direct call`);
      const args = topLevel(bracketed(prose, open));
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
        if (property !== undefined) {
          cwd = resolveArg(property.includes(':') ? property.replace(/^cwd\s*:/, '') : 'cwd', 'a cwd');
        } else if (/\bcwd\b/.test(options)) {
          refuse(use.index, `${launcher} with a cwd that is not a plain property`);
        }
      }
      launches.push({ line: lineOf(text, use.index), command, cwd });
    }
  }
  return launches.sort((a, b) => a.line - b.line);
}
