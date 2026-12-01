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
 * process launch it cannot resolve.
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
// Commands that name a program without running it (`command -v bun`).
const LOOKUPS = new Set(['command', 'which', 'type', 'hash']);
const LOCAL_FILE = /^[\w./-]+\.(?:sh|mjs|cjs|js|ts|mts)$/;
const SCRIPT_MODULE = /\.(?:mjs|cjs|js|ts|mts)$/;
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

  // `here` is the working directory of the process that loads the file.
  const addFile = (path: string, here: string): void => {
    const key = `${here}#${path}`;
    if (visited.has(key)) return;
    visited.add(key);
    files.add(path);
    const text = readFileSync(path, 'utf8');
    if (extname(path) === '.sh') {
      walkSegments(here, commandSegments(text));
    } else if (SCRIPT_MODULE.test(path)) {
      const reads = analyseModule(path, text, workspaceNames);
      for (const specifier of reads.imports) {
        if (!specifier.startsWith('.')) {
          const dir = workspace.get(splitSpecifier(specifier).name) as string;
          addFile(resolveWorkspaceImport(dir, specifier), here);
          continue;
        }
        const base = resolve(dirname(path), specifier);
        // TypeScript resolves an import of `x.js` to `x.ts` as well.
        const typescript = base.endsWith('.js') ? [base.replace(/\.js$/, '.ts')] : [];
        const target = [...MODULE_SUFFIXES.map((suffix) => base + suffix), ...typescript].find(isFile);
        if (!target) throw new Error(`${path}: cannot resolve ${specifier}`);
        addFile(target, here);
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
  };

  const walk = (dir: string, line: string): void => {
    commands.push({ cwd: where(dir), command: line });
    walkSegments(dir, commandSegments(line));
  };

  // Runs the commands in order; a `cd` moves the ones after it.
  const walkSegments = (dir: string, segments: string[]): void => {
    let here = dir;
    for (const part of segments) {
      const words = part.split(/\s+/);
      if (words[0] === 'source' || words[0] === '.') {
        // Bash resolves a sourced path from the working directory.
        const sourced = (words[1] ?? '').replace(/^(['"])(.*)\1$/, '$2');
        const target = resolve(here, sourced);
        if (!/^[\w./-]+$/.test(sourced) || !isFile(target)) throw new Error(`cannot resolve "${part}" in ${where(here)}`);
        addFile(target, here);
        continue;
      }
      if (words[0] === 'cd') {
        if (!words[1] || !/^[\w./-]+$/.test(words[1])) throw new Error(`cannot follow "${part}" in ${where(here)}`);
        here = resolve(here, words[1]);
        continue;
      }
      if (words[0] === 'eval' || words[0] === 'xargs') throw new Error(`cannot analyse "${part}" in ${where(here)}`);
      // A command named through a variable or quotes (`"${DIR}/build.sh"`), or
      // a runner behind an unknown word (`wrap -q bun run x`), hides what runs.
      // Local script paths among the arguments are followed below anyway.
      const unquoted = part.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, ' ').split(/\s+/).filter(Boolean);
      const hidesRunner = !startsWithRunner(part) && !LOOKUPS.has(words[0]) && unquoted.slice(1).some((w) => RUNNERS.has(w));
      if (/[$"'`]/.test(words[0]) || hidesRunner) {
        throw new Error(`cannot analyse "${part}" in ${where(here)}`);
      }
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
  };

  walk(cwd, commandLine);
  return { commands, files: [...files].sort(), launches };
}
