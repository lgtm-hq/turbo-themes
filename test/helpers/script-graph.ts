import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';

/**
 * Everything a shell command line runs from this repository, as text to
 * inspect: the command strings, package.json scripts reached through
 * `<package manager> run` (following `cd`), and every local file the
 * commands name (scripts, configs), with the relative modules those import
 * and the shell files they source.
 *
 * It fails closed on shell command lines and package.json scripts: a part
 * led by a runner (`bun`, `node`, `npm`, `./x.sh`, ...) that is neither a
 * known script, a local file nor `bun install` throws. Commands a reached
 * JavaScript module spawns itself (execSync and the like) are not walked;
 * callers scan the text of every reached file, which includes those
 * command strings.
 */
export interface ScriptGraph {
  /** Command strings, with the directory they run in. */
  commands: { cwd: string; command: string }[];
  /** Absolute paths of local files the commands run or load. */
  files: string[];
}

const RUNNERS = new Set(['bun', 'bunx', 'node', 'npm', 'npx', 'pnpm', 'yarn', 'uv', 'uvx', 'bash', 'sh', 'deno']);
const PACKAGE_MANAGERS = new Set(['bun', 'npm', 'pnpm', 'yarn']);
const LOCAL_FILE = /^[\w./-]+\.(?:sh|mjs|cjs|js|ts|mts)$/;
// Static imports and re-exports at the start of a statement (`... from '...'`,
// not text inside strings that happens to contain it), side-effect imports,
// and dynamic import/require.
const MODULE_IMPORT =
  /^\s*(?:import|export)\b[^'"`;]*?\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]|^\s*import\s+['"](\.{1,2}\/[^'"]+)['"]|\b(?:import|require)\s*\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/gm;
const SHELL_SOURCE = /^\s*(?:source|\.)\s+["']?([\w./${}-]+)["']?/gm;
const MODULE_SUFFIXES = ['', '.mjs', '.js', '.ts', '.cjs', '.mts', '/index.mjs', '/index.js', '/index.ts'];

function scriptsOf(dir: string): Record<string, string> {
  const manifest = join(dir, 'package.json');
  if (!existsSync(manifest)) throw new Error(`no package.json in ${dir}`);
  return (JSON.parse(readFileSync(manifest, 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {};
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

/** Whether a command line starts with a runner or a local executable. */
export function startsWithRunner(line: string): boolean {
  const first = line.trim().split(/\s+/)[0] ?? '';
  return RUNNERS.has(first) || first.startsWith('./');
}

/** Adds a file and, recursively, the local modules it imports or sources. */
function addFile(path: string, files: Set<string>): void {
  if (files.has(path)) return;
  files.add(path);
  const text = readFileSync(path, 'utf8');
  const shell = extname(path) === '.sh';
  for (const match of text.matchAll(shell ? SHELL_SOURCE : MODULE_IMPORT)) {
    const specifier = match[1] ?? match[2] ?? match[3];
    const base = resolve(dirname(path), specifier);
    // TypeScript resolves an import of `x.js` to `x.ts` as well.
    const typescript = base.endsWith('.js') ? [base.replace(/\.js$/, '.ts')] : [];
    const target = [...MODULE_SUFFIXES.map((suffix) => base + suffix), ...typescript].find(isFile);
    if (target) addFile(target, files);
    else if (!specifier.includes('$')) throw new Error(`${path}: cannot resolve ${specifier}`);
  }
}

/** Walks `commandLine`, run in `cwd` (inside `root`), through every script it reaches. */
export function scriptGraph(root: string, cwd: string, commandLine: string): ScriptGraph {
  const commands: ScriptGraph['commands'] = [];
  const files = new Set<string>();
  const visited = new Set<string>();

  const walk = (dir: string, line: string): void => {
    commands.push({ cwd: relative(root, dir) || '.', command: line });
    let here = dir;
    for (const part of line.split(/&&|\|\||;|\|/).map((p) => p.trim())) {
      const words = part.split(/\s+/).filter((w) => w !== '' && !/^\w+=/.test(w));
      if (words.length === 0) continue;
      if (words[0] === 'cd' && words[1]) {
        here = resolve(here, words[1]);
        continue;
      }
      if (PACKAGE_MANAGERS.has(words[0]) && words[1] === 'run' && words[2]) {
        const key = `${here}#${words[2]}`;
        if (visited.has(key)) continue;
        visited.add(key);
        const script = scriptsOf(here)[words[2]];
        if (script === undefined) throw new Error(`no script "${words[2]}" in ${join(here, 'package.json')}`);
        walk(here, script);
        continue;
      }
      const local = words.filter((word) => LOCAL_FILE.test(word) && isFile(resolve(here, word)));
      local.forEach((word) => addFile(resolve(here, word), files));
      const isInstall = words[0] === 'bun' && words[1] === 'install';
      if (startsWithRunner(words.join(' ')) && local.length === 0 && !isInstall) {
        throw new Error(`cannot analyse "${part}" in ${relative(root, here) || '.'}`);
      }
    }
  };

  walk(cwd, commandLine);
  return { commands, files: [...files].sort() };
}
