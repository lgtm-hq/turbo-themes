import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { loadVersionPrCaller, ROOT } from './helpers/release-version-pr-caller';
import { scriptGraph, startsWithRunner } from './helpers/script-graph';

// Issue #1526 / lgtm-hq/lgtm-ci#1770: lgtm-ci is turning on harden-runner's
// disable-sudo-and-containers for the version-update hook job. The hook and every
// script it runs must therefore never call sudo or a container runtime;
// this fails as soon as any of them mentions one.

const FORBIDDEN = /\b(?:sudo|docker|podman|nerdctl|buildah)\b/i;
const HOOK = String(loadVersionPrCaller().jobs[0].with['version-update-script']);

/**
 * The command lines the hook runs: every line led by a runner or a local
 * executable. The hook's own text is scanned as a whole besides.
 */
function hookCommandLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(startsWithRunner);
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

  test('follows a script run with arguments and parts joined by ;, || or |', () => {
    const graph = scriptGraph(root, root, 'bun run inner --verbose; true || node tools/a.mjs | cat');
    expect(graph.files.map((f) => relative(root, f))).toEqual(['tools/a.mjs', 'tools/lib/b.mjs']);
  });

  test('follows extensionless and side-effect imports, not path-like string constants', () => {
    write('tools/a.mjs', "import { b } from './lib/b';\nimport './lib/setup.mjs';\nexport const DIST = './dist';\n");
    write('tools/lib/setup.mjs', 'globalThis.x = 1;\n');
    expect(scriptGraph(root, root, 'node tools/a.mjs').files.map((f) => relative(root, f))).toEqual([
      'tools/a.mjs',
      'tools/lib/b.mjs',
      'tools/lib/setup.mjs',
    ]);
  });

  test('follows shell files a script sources, relative to the sourcing file', () => {
    write('tools/lib.sh', 'true\n');
    write('tools/other.sh', 'true\n');
    write('tools/run.sh', '#!/usr/bin/env bash\nsource ./lib.sh\n. "./other.sh"\n');
    expect(scriptGraph(root, root, './tools/run.sh').files.map((f) => relative(root, f))).toEqual([
      'tools/lib.sh',
      'tools/other.sh',
      'tools/run.sh',
    ]);
  });

  test.each([
    ['a runner with no script or file it can follow', 'uv run something'],
    ['a local executable that does not exist', './tools/missing.sh'],
    ['an inline node program', "node -e 'require(1)'"],
  ])('fails closed on %s', (_, line) => {
    expect(() => scriptGraph(root, root, line)).toThrow('cannot analyse');
  });

  test('resolves a .js import to its .ts source and ignores import text inside strings', () => {
    write(
      'tools/a.mjs',
      "/** @returns {import('./lib/types.js').T} */\nconst code = `import x from './generated/nowhere.js';`;\n",
    );
    write('tools/lib/types.ts', 'export type T = string;\n');
    expect(scriptGraph(root, root, 'node tools/a.mjs').files.map((f) => relative(root, f))).toEqual([
      'tools/a.mjs',
      'tools/lib/types.ts',
    ]);
  });

  test('fails closed on an import it cannot resolve', () => {
    write('tools/a.mjs', "import { c } from './lib/missing';\n");
    expect(() => scriptGraph(root, root, 'node tools/a.mjs')).toThrow('cannot resolve ./lib/missing');
  });

  test('allows bun install, which runs no repository script', () => {
    expect(scriptGraph(root, root, 'bun install --frozen-lockfile --ignore-scripts').files).toEqual([]);
  });

  test('walks every runner-led line of a hook, not only bun and node', () => {
    write('tools/check.sh', '#!/usr/bin/env bash\nsudo true\n');
    write('hook.sh', '#!/usr/bin/env bash\n./tools/check.sh\nbun run build\n');
    expect(offenders(root, join(root, 'hook.sh'))).toEqual(['tools/check.sh']);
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
