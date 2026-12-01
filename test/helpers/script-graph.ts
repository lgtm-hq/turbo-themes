import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { analyseModule } from './module-analysis';
import { commandSegments } from './shell-segments';
import { resolveWorkspaceImport, splitSpecifier, workspacePackages } from './workspace-packages';

/**
 * Everything a shell command line runs from this repository, as text to
 * inspect: the command strings, package.json scripts reached through
 * `<package manager> run` (following `cd`), every local file the commands
 * name (scripts, configs), the relative modules those import, every command
 * of reached shell scripts and the files they source (./shell-segments.ts),
 * and what reached JavaScript modules load and launch (./module-analysis.ts).
 *
 * It fails closed: a part led by a runner (`bun`, `node`, `npm`, `./x.sh`,
 * ...) that is neither a known script, a local file, `bun install` nor a
 * declared dependency's binary throws, and so does any import, source or
 * process launch it cannot resolve, and any loaded file it does not read.
 *
 * Scope (#1526): a regression guard for code written in the ordinary way,
 * giving early warning before lgtm-hq/lgtm-ci#1770 turns on
 * disable-sudo-and-containers for the hook job. It is not the security
 * boundary: harden-runner enforces that at run time, and a hook that reaches
 * sudo then fails loudly. Every form ordinary code here could use to load
 * code or start a process is followed or refused; deliberate obfuscation is
 * covered only where refusing a whole class is cheap.
 */
export interface ScriptGraph {
  /** Command strings, with the directory they run in. */
  commands: { cwd: string; command: string }[];
  /** Absolute paths of local files the commands run or load. */
  files: string[];
  /** Processes reached modules launch, as `<file>:<line>` and the command. */
  launches: { at: string; cwd: string; command: string }[];
}

const RUNNERS = new Set(['bun', 'bunx', 'node', 'npm', 'npx', 'pnpm', 'yarn', 'uv', 'uvx', 'bash', 'sh', 'deno']);
const PACKAGE_MANAGERS = new Set(['bun', 'npm', 'pnpm', 'yarn']);
const PACKAGE_EXECUTORS = new Set(['bunx', 'npx']);
// Commands accepted without being followed: shell builtins that run no
// program, lookups that only name one (`command -v bun`), and the utilities
// the hook graph uses. Anything else that is not a runner, a function of the
// script itself or an installed dependency's binary is refused.
const KNOWN_COMMANDS = new Set([
  ':', 'set', 'echo', 'printf', 'exit', 'return', 'for', '[[', '[', 'test', 'true', 'false', 'local', 'shift',
  'command', 'which', 'type', 'hash',
  'cp', 'jq',
]);
const SHELL_FUNCTION = /^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)\s*\{/gm;
const LOCAL_FILE = /^[\w./-]+\.(?:sh|mjs|cjs|js|ts|mts)$/;
const SCRIPT_MODULE = /\.(?:mjs|cjs|js|ts|mts)$/;
// Loaded as data, never run.
const DATA_FILE = /\.json$/;
// A dependency binary is named, never reached by a path.
const BINARY_NAME = /^[A-Za-z0-9_@][\w.@+-]*$/;
const MODULE_SUFFIXES = ['', '.mjs', '.js', '.ts', '.cjs', '.mts', '/index.mjs', '/index.js', '/index.ts'];

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

function scriptsOf(dir: string): Record<string, string> {
  const manifest = join(dir, 'package.json');
  if (!existsSync(manifest)) throw new Error(`no package.json in ${dir}`);
  return (readJson(manifest).scripts as Record<string, string> | undefined) ?? {};
}

/** Whether a package.json from `dir` up to `root` declares `name` as a dependency. */
function declaresDependency(root: string, dir: string, name: string): boolean {
  for (let here = dir; ; here = dirname(here)) {
    const manifest = join(here, 'package.json');
    if (existsSync(manifest)) {
      const json = readJson(manifest);
      if (['dependencies', 'devDependencies'].some((key) => name in ((json[key] as object | undefined) ?? {}))) {
        return true;
      }
    }
    if (here === root || !here.startsWith(root)) return false;
  }
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

/** Whether a command line starts with a runner or a local executable. */
function startsWithRunner(line: string): boolean {
  const first = line.trim().split(/\s+/)[0] ?? '';
  return RUNNERS.has(first) || first.startsWith('./');
}

/** Walks `commandLine`, run in `cwd` (inside `root`), through every script it reaches. */
export function scriptGraph(root: string, cwd: string, commandLine: string): ScriptGraph {
  const commands: ScriptGraph['commands'] = [];
  const launches: ScriptGraph['launches'] = [];
  const files = new Set<string>();
  const visited = new Set<string>();
  const where = (dir: string): string => relative(root, dir) || '.';
  const workspace = workspacePackages(root);
  const workspaceNames = new Set(workspace.keys());

  // `here` is the working directory of the process that loads the file;
  // `as` says how it is loaded: run by a command (by its extension), sourced
  // by a shell, or imported by a module. A file read neither as a shell
  // script, nor as a module, nor as JSON data is refused. For a shell script,
  // returns the directory it ends in (a sourced `cd` persists).
  const addFile = (path: string, here: string, as: 'run' | 'source' | 'import' = 'run'): string | undefined => {
    const shell = as === 'source' || (as === 'run' && extname(path) === '.sh');
    if (!shell && !SCRIPT_MODULE.test(path) && !(as === 'import' && DATA_FILE.test(path))) {
      throw new Error(`${relative(root, path)} is loaded but is not a file the walker reads`);
    }
    const key = `${here}#${path}`;
    if (visited.has(key)) return undefined;
    visited.add(key);
    files.add(path);
    const text = readFileSync(path, 'utf8');
    if (shell) {
      const functions = new Set([...text.matchAll(SHELL_FUNCTION)].map((m) => m[1]));
      return walkSegments(here, commandSegments(text), functions);
    }
    if (SCRIPT_MODULE.test(path)) {
      const reads = analyseModule(path, text, workspaceNames);
      for (const specifier of reads.imports) {
        if (!specifier.startsWith('.')) {
          const dir = workspace.get(splitSpecifier(specifier).name) as string;
          addFile(resolveWorkspaceImport(dir, specifier), here, 'import');
          continue;
        }
        const base = resolve(dirname(path), specifier);
        // TypeScript resolves an import of `x.js` to `x.ts` as well.
        const typescript = base.endsWith('.js') ? [base.replace(/\.js$/, '.ts')] : [];
        const target = [...MODULE_SUFFIXES.map((suffix) => base + suffix), ...typescript].find(isFile);
        if (!target) throw new Error(`${path}: cannot resolve ${specifier}`);
        addFile(target, here, 'import');
      }
      for (const launch of reads.launches) {
        const dir = launch.cwd ?? here;
        if (dir !== root && !dir.startsWith(root + sep)) {
          throw new Error(`${path}:${launch.line}: launches in ${dir}, outside the repository`);
        }
        launches.push({ at: `${relative(root, path)}:${launch.line}`, cwd: where(dir), command: launch.command });
        walk(dir, launch.command);
      }
    }
    return undefined;
  };

  const walk = (dir: string, line: string): void => {
    commands.push({ cwd: where(dir), command: line });
    walkSegments(dir, commandSegments(line));
  };

  /** Whether `word` is an installed dependency's binary, seen from `dir`. */
  const dependencyBinary = (dir: string, word: string): boolean => {
    if (!BINARY_NAME.test(word) || word === '..') return false;
    for (let here = dir; here === root || here.startsWith(root + sep); here = dirname(here)) {
      if (isFile(join(here, 'node_modules', '.bin', word))) return true;
      if (here === root) break;
    }
    return false;
  };

  // Runs the commands in order; a `cd` moves the ones after it. Returns the
  // directory the commands end in.
  const walkSegments = (dir: string, segments: string[], functions = new Set<string>()): string => {
    let here = dir;
    for (const part of segments) {
      const words = part.split(/\s+/);
      if (words[0] === 'source' || words[0] === '.') {
        // Bash resolves a sourced path from the working directory.
        const sourced = (words[1] ?? '').replace(/^(['"])(.*)\1$/, '$2');
        const target = resolve(here, sourced);
        if (!/^[\w./-]+$/.test(sourced) || !isFile(target)) throw new Error(`cannot resolve "${part}" in ${where(here)}`);
        here = addFile(target, here, 'source') ?? here;
        continue;
      }
      if (words[0] === 'cd') {
        if (!words[1] || !/^[\w./-]+$/.test(words[1])) throw new Error(`cannot follow "${part}" in ${where(here)}`);
        here = resolve(here, words[1]);
        continue;
      }
      // Anything but a runner must be a known command, a function of this
      // script or a dependency's binary: an unknown word (`make`, `python3
      // x.py`, `"${DIR}/build.sh"`, `wrap bun run x`) could run anything.
      const known = KNOWN_COMMANDS.has(words[0]) || functions.has(words[0]) || dependencyBinary(here, words[0]);
      if (!startsWithRunner(part) && !known) throw new Error(`cannot analyse "${part}" in ${where(here)}`);
      if (PACKAGE_MANAGERS.has(words[0]) && words[1] === 'run' && words[2]) {
        const key = `${here}#run#${words[2]}`;
        if (visited.has(key)) continue;
        visited.add(key);
        const script = scriptsOf(here)[words[2]];
        if (script === undefined) throw new Error(`no script "${words[2]}" in ${join(here, 'package.json')}`);
        walk(here, script);
        continue;
      }
      const local = words.filter((word) => LOCAL_FILE.test(word) && isFile(resolve(here, word)));
      local.forEach((word) => addFile(resolve(here, word), here));
      const isInstall = words[0] === 'bun' && words[1] === 'install';
      // `bunx <bin>` of a declared dependency runs that package, not repository code.
      const isDependencyBinary =
        PACKAGE_EXECUTORS.has(words[0]) && words[1] !== undefined && declaresDependency(root, here, words[1]);
      if (startsWithRunner(words.join(' ')) && local.length === 0 && !isInstall && !isDependencyBinary) {
        throw new Error(`cannot analyse "${part}" in ${where(here)}`);
      }
    }
    return here;
  };

  walk(cwd, commandLine);
  return { commands, files: [...files].sort(), launches };
}
