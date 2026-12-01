import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { loadVersionPrCaller, ROOT } from './helpers/release-version-pr-caller';
import { scriptGraph } from './helpers/script-graph';

// Issue #1526 / lgtm-hq/lgtm-ci#1770: lgtm-ci runs the version-update hook
// job with harden-runner's disable-sudo-and-containers. The hook and every
// script it runs must therefore never call sudo or a container runtime;
// this fails as soon as any of them mentions one.

const FORBIDDEN = /\b(?:sudo|docker|podman|nerdctl|buildah)\b/i;
const HOOK = String(loadVersionPrCaller().jobs[0].with['version-update-script']);

/** The command lines the hook runs: its non-comment `bun` and `node` lines. */
function hookCommandLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^(?:bun|node)\s/.test(line));
}

function offenders(root: string, hookPath: string): string[] {
  const hookText = readFileSync(hookPath, 'utf8');
  const found = FORBIDDEN.test(hookText) ? [relative(root, hookPath)] : [];
  for (const line of hookCommandLines(hookText)) {
    const graph = scriptGraph(root, root, line);
    found.push(...graph.commands.filter((c) => FORBIDDEN.test(c.command)).map((c) => `${c.cwd}: ${c.command}`));
    found.push(...graph.files.filter((f) => FORBIDDEN.test(readFileSync(f, 'utf8'))).map((f) => relative(root, f)));
  }
  return found;
}

describe('the version-update hook needs no sudo and no containers', () => {
  test('neither the hook nor anything it runs mentions sudo or a container runtime', () => {
    expect(offenders(ROOT, join(ROOT, HOOK))).toEqual([]);
  });

  test('the walk reaches the build scripts and the bundler config', () => {
    const files = hookCommandLines(readFileSync(join(ROOT, HOOK), 'utf8'))
      .flatMap((line) => scriptGraph(ROOT, ROOT, line).files)
      .map((f) => relative(ROOT, f));
    expect(files).toContain('scripts/prepare-style-dictionary.mjs');
    expect(files).toContain('vite.js.config.js');
    expect(files).toContain('scripts/utils/validation.mjs');
  });
});

describe('scriptGraph', () => {
  let root: string;

  function write(path: string, text: string): void {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'script-graph-'));
    write(
      'package.json',
      JSON.stringify({ scripts: { build: 'bun run inner && cd pkg && bun run build', inner: 'node tools/a.mjs' } }),
    );
    write('tools/a.mjs', "import { b } from './lib/b.mjs';\nb();\n");
    write('tools/lib/b.mjs', 'export const b = () => 1;\n');
    write('pkg/package.json', JSON.stringify({ scripts: { build: 'FOO=1 vite build --config vite.config.js' } }));
    write('pkg/vite.config.js', 'export default {};\n');
    write('hook.sh', '#!/usr/bin/env bash\n# comment\nbun run build\n');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test('follows bun run, cd into sub-packages, script files and their relative imports', () => {
    const graph = scriptGraph(root, root, 'bun run build');
    expect(graph.files.map((f) => relative(root, f))).toEqual(['pkg/vite.config.js', 'tools/a.mjs', 'tools/lib/b.mjs']);
    expect(graph.commands.map((c) => c.cwd)).toEqual(['.', '.', '.', 'pkg']);
  });

  test('fails on a script name that does not exist', () => {
    expect(() => scriptGraph(root, root, 'bun run missing')).toThrow('no script "missing"');
  });

  test.each([
    ['the hook itself', 'hook.sh', '#!/usr/bin/env bash\nsudo true\nbun run build\n'],
    ['a package.json script', 'package.json', JSON.stringify({ scripts: { build: 'bun run inner', inner: 'docker run x' } })],
    ['an imported module', 'tools/lib/b.mjs', "execSync('sudo apt-get install x');\n"],
    ['a sub-package config', 'pkg/vite.config.js', '// spawns podman\n'],
  ])('reports sudo or a container runtime in %s', (_, path, text) => {
    write(path, text);
    expect(offenders(root, join(root, 'hook.sh'))).not.toEqual([]);
  });

  test('reports nothing for a clean tree', () => {
    expect(offenders(root, join(root, 'hook.sh'))).toEqual([]);
  });
});
