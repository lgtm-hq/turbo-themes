import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

/**
 * Everything a shell command line runs from this repository, as text to
 * inspect: the command strings, package.json scripts reached through
 * `bun run` / `npm run` (following `cd`), and every local file the commands
 * name (scripts, configs) with the relative modules those import.
 */
export interface ScriptGraph {
  /** Command strings, with the directory they run in. */
  commands: { cwd: string; command: string }[];
  /** Absolute paths of local files the commands run or load. */
  files: string[];
}

const RUN = /^(?:bun|npm)\s+run\s+([\w:.-]+)$/;
const LOCAL_FILE = /^[\w./-]+\.(?:sh|mjs|cjs|js|ts|mts)$/;
const RELATIVE_IMPORT = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;

function scriptsOf(dir: string): Record<string, string> {
  const manifest = join(dir, 'package.json');
  if (!existsSync(manifest)) throw new Error(`no package.json in ${dir}`);
  return (JSON.parse(readFileSync(manifest, 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {};
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

/** Follows the relative imports of a module, depth first. */
function addFile(path: string, files: Set<string>): void {
  if (files.has(path)) return;
  files.add(path);
  for (const match of readFileSync(path, 'utf8').matchAll(RELATIVE_IMPORT)) {
    const target = resolve(dirname(path), match[1]);
    if (isFile(target)) addFile(target, files);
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
    for (const part of line.split('&&').map((p) => p.trim())) {
      const words = part.split(/\s+/).filter((w) => !/^\w+=/.test(w));
      if (words[0] === 'cd' && words[1]) {
        here = resolve(here, words[1]);
        continue;
      }
      const run = RUN.exec(words.join(' '));
      if (run) {
        const key = `${here}#${run[1]}`;
        if (visited.has(key)) continue;
        visited.add(key);
        const script = scriptsOf(here)[run[1]];
        if (script === undefined) throw new Error(`no script "${run[1]}" in ${join(here, 'package.json')}`);
        walk(here, script);
        continue;
      }
      for (const word of words) {
        const path = resolve(here, word);
        if (LOCAL_FILE.test(word) && isFile(path)) addFile(path, files);
      }
    }
  };

  walk(cwd, commandLine);
  return { commands, files: [...files].sort() };
}
