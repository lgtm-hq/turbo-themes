import { isAbsolute } from 'node:path';
import { bracketed, codeOnly, evaluate, lineOf, moduleConstants, stringLiteral, topLevel } from './js-source';
import { splitSpecifier } from './workspace-packages';

/**
 * What a reached JavaScript or TypeScript module loads and launches, read
 * from its source for the script walker in ./script-graph.ts.
 *
 * An allowlist, not a list of refused spellings: a module is accepted only
 * when everything that could load code or start a process is in a form read
 * here, and anything else throws with the file and line.
 *
 * - Loading: every `import ... from`, `export ... from`, `import()` and
 *   `require()` names a single plain string literal. A relative one is
 *   returned for the walker to follow; a bare one must be an allowed
 *   built-in or package; `child_process` only as a named import of the
 *   launchers below. Every other use of `import` or `require` is refused.
 * - Launching: `exec`, `execSync`, `execFile`, `execFileSync`, `spawn` and
 *   `spawnSync`, called directly, with a literal command (or program and
 *   argument list) or a module-level constant, and an object-literal
 *   options argument whose keys are all known; `cwd` must evaluate.
 * - Never read: the `Bun` global, any reference to `globalThis` or `global`,
 *   `import.meta` beyond `url`, `dirname` and `filename`, any `.require(`
 *   member call, `process` bindings and `getBuiltinModule`, `Worker`,
 *   `eval`/`Function`, `createRequire`, and `\u` escapes in identifiers.
 *
 * Scope: see ./script-graph.ts; this is a regression guard for ordinary code,
 * not the security boundary.
 */
export interface Launch {
  line: number;
  /** The command line as a shell would see it (argv entries quoted as needed). */
  command: string;
  /** Absolute working directory, or undefined to inherit the caller's. */
  cwd: string | undefined;
}

export interface ModuleReads {
  /** Specifiers to follow: relative ones and bare imports of this repository's own workspace packages. */
  imports: string[];
  launches: Launch[];
}

const LAUNCHERS = new Set(['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync']);
const SHELL_LAUNCHERS = new Set(['exec', 'execSync']);
const CHILD_PROCESS = new Set(['child_process', 'node:child_process']);
// Built-in modules a reached module may load; none of them starts a process.
const BUILTINS = new Set(['fs', 'path', 'url', 'crypto']);
// Third-party packages the hook's build loads, installed from bun.lock. They
// run as dependency code; adding one is a reviewed change to this list.
const PACKAGES = new Set([
  '@catppuccin/palette',
  '@radix-ui/colors',
  '@rose-pine/palette',
  'ajv',
  'ajv-formats',
  'ayu',
  'style-dictionary',
  'vite',
]);
// Launch options read here; any other key (env, shell, argv0, ...) is refused.
const OPTION_KEYS = new Set(['cwd', 'stdio', 'encoding', 'timeout', 'maxBuffer', 'input', 'killSignal', 'windowsHide']);
// Ways to reach a process or load code that no specifier or launch above names.
const NEVER_READ: [RegExp, string][] = [
  [/(?<![\w.$])Bun\b/g, 'the Bun global is not read'],
  [/(?<![\w.$])(?:globalThis|global)\b/g, 'the global object is not read'],
  [/(?<![\w.$])import\s*\.\s*meta\b(?!\s*\.\s*(?:url|dirname|filename)\b)/g, 'import.meta is read only as url, dirname or filename'],
  [/\.\s*require\s*\(/g, 'a .require( member call is not read'],
  [/(?<![\w.$])process\s*(?:\[|\??\.\s*(?:binding|_linkedBinding|dlopen|getBuiltinModule)\b)/g, 'process bindings are not read'],
  [/(?<![\w.$])(?<!\btypeof\s+)process\b(?!\s*\??\.)/g, 'process is read only through a property access or typeof'],
  [/(?<![\w.$])Worker\b/g, 'Worker is not read'],
  [/\\u[0-9A-Fa-f{]/g, 'an escape in an identifier is not read'],
  [/(?<![\w.$])(?:eval|Function)\s*\(|\bnew\s+Function\b/g, 'code built from strings is not read'],
  [/(?<![\w.$])createRequire\b/g, 'createRequire is not read'],
];
const STATIC_IMPORT = /^[ \t]*import\b(?!\s*[.(])([^;'"`]*?)(['"`])/gm;
const STATIC_EXPORT = /^[ \t]*export\b([^;'"`]*?)\bfrom\s*(['"`])/gm;
const NAMED_CLAUSE = /^\s*(type\s+)?\{([^}]*)\}\s*from\s*$/;
const FUNCTION_ARG = /^(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|\w+\s*=>)/;
// Every identifier that is not a property access; launcher names are looked up among them.
const IDENTIFIER = /(?<![\w.$])[A-Za-z_$][\w$]*/g;
const PLAIN_WORD = /^[\w./:=@%+,-]+$/;

/** An argv entry as a shell would need it written. */
function shellWord(arg: string): string {
  return PLAIN_WORD.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

/** `workspace` names this repository's own packages: a bare import of one is followed. */
export function analyseModule(file: string, text: string, workspace: ReadonlySet<string> = new Set()): ModuleReads {
  const refuse = (index: number, why: string): never => {
    throw new Error(`${file}:${lineOf(text, index)}: ${why}`);
  };
  // `prose` keeps string contents (for specifiers and arguments); `code`
  // blanks them, so names are only found where code uses them.
  const prose = codeOnly(text, true);
  const code = codeOnly(text);
  for (const [pattern, why] of NEVER_READ) {
    const hit = pattern.exec(code);
    pattern.lastIndex = 0;
    if (hit) refuse(hit.index, why);
  }

  const imports: string[] = [];
  const launcherNames = new Map<string, string>();
  const statementSpans: [number, number][] = [];
  const readSpecifier = (quoteAt: number): { value: string; end: number } => {
    const quote = prose[quoteAt];
    const close = prose.indexOf(quote, quoteAt + 1);
    const value = close === -1 ? undefined : stringLiteral(prose.slice(quoteAt, close + 1));
    return value === undefined ? refuse(quoteAt, 'a module specifier that is not a plain string literal') : { value, end: close + 1 };
  };
  // `named` is a static `import { ... }` clause; `typeOnly` for `import type { ... }`.
  const loadModule = (specifier: string, at: number, named?: { names: string; typeOnly: boolean }): void => {
    if (specifier.startsWith('./') || specifier.startsWith('../') || workspace.has(splitSpecifier(specifier).name)) {
      imports.push(specifier);
    } else if (CHILD_PROCESS.has(specifier)) {
      if (named === undefined) refuse(at, `${specifier} is read only as a named import of its launchers`);
      if (named.typeOnly) return; // erased at compile time
      for (const spec of named.names.split(',').map((s) => s.trim()).filter(Boolean)) {
        if (spec.startsWith('type ')) continue; // erased at compile time
        const [imported, local = imported] = spec.split(/\s+as\s+/).map((s) => s.trim());
        if (!LAUNCHERS.has(imported)) refuse(at, `child_process ${imported} is not read`);
        if (!/^[A-Za-z_$][\w$]*$/.test(local)) refuse(at, `child_process import name ${local} is not read`);
        launcherNames.set(local, imported);
      }
    } else {
      const builtin = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
      if (!BUILTINS.has(builtin) && (specifier.startsWith('node:') || !PACKAGES.has(splitSpecifier(specifier).name))) {
        refuse(at, `module "${specifier}" is not in the allowed set`);
      }
    }
  };

  for (const pattern of [STATIC_IMPORT, STATIC_EXPORT]) {
    for (const match of code.matchAll(pattern)) {
      const quoteAt = match.index + match[0].length - 1;
      const { value, end } = readSpecifier(quoteAt);
      const clause = pattern === STATIC_IMPORT ? NAMED_CLAUSE.exec(match[1]) : null;
      loadModule(value, match.index, clause ? { names: clause[2], typeOnly: clause[1] !== undefined } : undefined);
      statementSpans.push([match.index, end]);
    }
  }
  const inStatement = (at: number): boolean => statementSpans.some(([from, to]) => at >= from && at < to);
  // A `from '...'` clause outside a statement read above (an export or import
  // that does not start its line) loads a module the walker would not see.
  for (const clause of code.matchAll(/(?<![\w.$])from\s*['"`]/g)) {
    if (!inStatement(clause.index)) refuse(clause.index, 'a module loading form the walker does not read');
  }

  for (const use of code.matchAll(/(?<![\w.$])(import|require)\b/g)) {
    if (inStatement(use.index)) continue;
    const after = code.slice(use.index + use[1].length).match(/^\s*(\.|\()?/)?.[1];
    if (use[1] === 'import' && after === '.' && /^import\s*\.\s*meta\b/.test(code.slice(use.index))) continue;
    if (after !== '(') refuse(use.index, `${use[1]} is used other than by a direct call`);
    const open = code.indexOf('(', use.index);
    const args = topLevel(bracketed(prose, open));
    const optionsOk = use[1] === 'import' ? args.length <= 2 : args.length === 1;
    const value = optionsOk ? stringLiteral(args[0] ?? '') : undefined;
    if (value === undefined) refuse(use.index, 'a module specifier that is not a plain string literal');
    loadModule(value as string, use.index);
  }

  // Static import statements blanked: the names in their braces are not uses.
  const calls = code.split('');
  for (const [from, to] of statementSpans) for (let i = from; i < to; i += 1) if (calls[i] !== '\n') calls[i] = ' ';
  const callView = calls.join('');
  const constants = moduleConstants(file, text, code);
  const launches: Launch[] = [];
  for (const use of callView.matchAll(IDENTIFIER)) {
    const local = use[0];
    const launcher = launcherNames.get(local);
    if (launcher === undefined) continue;
    const open = use.index + local.length + (/^\s*/.exec(callView.slice(use.index + local.length))?.[0].length ?? 0);
    if (callView[open] !== '(') refuse(use.index, `${local} is used other than by a direct call`);
    launches.push(readLaunch(launcher, topLevel(bracketed(prose, open)), (why) => refuse(use.index, why), {
      file,
      constants,
      line: lineOf(text, use.index),
    }));
  }
  return { imports, launches };
}

/** One launch call, from its argument list. */
function readLaunch(
  launcher: string,
  callArgs: string[],
  refuse: (why: string) => never,
  where: { file: string; constants: Map<string, string>; line: number },
): Launch {
  // A trailing completion callback (exec, execFile, ...) is not an option.
  const args = FUNCTION_ARG.test(callArgs[callArgs.length - 1] ?? '') ? callArgs.slice(0, -1) : callArgs;
  const literal = (arg: string | undefined, what: string): string =>
    (arg === undefined ? undefined : evaluate(arg, where.file, where.constants)) ??
    refuse(`${launcher} with ${what} that is not a literal: ${arg ?? '(none)'}`);
  let command: string;
  let options: string | undefined;
  if (SHELL_LAUNCHERS.has(launcher)) {
    command = literal(args[0], 'a command');
    options = args[1];
  } else {
    const program = literal(args[0], 'a program');
    const list = args[1]?.startsWith('[') ? topLevel(bracketed(args[1], 0)) : undefined;
    const rest = (list ?? []).map((arg) => shellWord(literal(arg, 'an argument')));
    command = [shellWord(program), ...rest].join(' ');
    options = list ? args[2] : args[1];
  }
  let cwd: string | undefined;
  if (options !== undefined) {
    if (!options.startsWith('{')) refuse(`${launcher} with options that are not an object literal`);
    const seen = new Set<string>();
    for (const property of topLevel(bracketed(options, 0))) {
      const match = /^(['"]?)([A-Za-z_]\w*)\1\s*:\s*([\s\S]+)$/.exec(property) ?? /^()([A-Za-z_]\w*)()$/.exec(property);
      if (!match) refuse(`${launcher} with an option that is not a plain property: ${property}`);
      const [, , key, value] = match as RegExpExecArray;
      if (!OPTION_KEYS.has(key)) refuse(`${launcher} with option ${key}, which is not read`);
      if (seen.has(key)) refuse(`${launcher} with option ${key} given twice`);
      seen.add(key);
      if (key === 'cwd') {
        cwd = literal(value || key, 'a cwd');
        if (!isAbsolute(cwd)) refuse(`${launcher} with a cwd that is not absolute: ${cwd}`);
      }
    }
  }
  return { line: where.line, command, cwd };
}
