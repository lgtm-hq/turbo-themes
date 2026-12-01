import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { hookScript, ROOT } from './helpers/release-version-pr-caller';
import { type ScriptGraph, scriptGraph } from './helpers/script-graph';

// Issue #1526 / lgtm-hq/lgtm-ci#1770: lgtm-ci is turning on harden-runner's
// disable-sudo-and-containers for the version-update hook job. The hook and every
// script it runs must therefore never call sudo or a container runtime;
// this fails as soon as any of them mentions one.

const FORBIDDEN = /\b(?:sudo|docker|podman|nerdctl|buildah)\b/i;
const HOOK = hookScript();

/** Everything the hook runs, walked from the hook as the reusable starts it. */
function hookGraph(root: string, hook: string) {
  return scriptGraph(root, root, `./${hook}`);
}

function offenders(root: string, hook: string, graph = hookGraph(root, hook)): string[] {
  return [
    ...graph.commands.filter((c) => FORBIDDEN.test(c.command)).map((c) => `${c.cwd}: ${c.command}`),
    ...graph.files.filter((f) => FORBIDDEN.test(readFileSync(f, 'utf8'))).map((f) => relative(root, f)),
  ];
}

describe('the version-update hook needs no sudo and no containers', () => {
  // Walked lazily, once: a refusal fails a named test, not the whole file.
  let walked: ScriptGraph | undefined;
  const graph = (): ScriptGraph => (walked ??= hookGraph(ROOT, HOOK));

  test('neither the hook nor anything it runs mentions sudo or a container runtime', () => {
    expect(offenders(ROOT, HOOK, graph())).toEqual([]);
  });

  test('the walk reaches the hook, the build scripts and the bundler config', () => {
    const files = graph().files.map((f) => relative(ROOT, f));
    expect(files).toContain(HOOK);
    expect(files).toContain('scripts/prepare-style-dictionary.mjs');
    expect(files).toContain('vite.js.config.js');
    expect(files).toContain('scripts/utils/validation.mjs');
  });

  test('every process a reached module launches is resolved, and the files it names are walked', () => {
    // scriptGraph throws on any launch it cannot resolve. The files a launch
    // names (the formatted sources) are reached through that launch only.
    const files = graph().files.map((f) => relative(ROOT, f));
    const named = graph().launches.flatMap((launch) =>
      launch.command
        .split(/\s+/)
        .filter((word) => existsSync(join(ROOT, launch.cwd, word)) && /\.\w+$/.test(word))
        .map((word) => relative(ROOT, join(ROOT, launch.cwd, word))),
    );
    expect(named.length).toBeGreaterThan(0);
    expect(files).toEqual(expect.arrayContaining(named));
    expect(graph().launches.map((l) => l.command)).toContain('bun run build:core');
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

  test('follows shell files a script sources, from the working directory, mid-line ones included', () => {
    write('tools/lib.sh', 'true\n');
    write('tools/other.sh', 'true\n');
    write('tools/run.sh', '#!/usr/bin/env bash\n[[ -f x ]] || source ./tools/lib.sh\ntrue; . "./tools/other.sh"\n');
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
    expect(offenders(root, 'hook.sh')).toEqual(['tools/check.sh']);
  });

  test.each([
    ['the hook itself', 'hook.sh', '#!/usr/bin/env bash\nsudo true\nbun run build\n'],
    ['a package.json script', 'package.json', JSON.stringify({ scripts: { build: 'bun run inner', inner: 'docker run x' } })],
    ['an imported module', 'tools/lib/b.mjs', "execSync('sudo apt-get install x');\n"],
    ['a sub-package config', 'pkg/vite.config.js', '// spawns podman\n'],
  ])('reports sudo or a container runtime in %s', (_, path, text) => {
    write(path, text);
    expect(offenders(root, 'hook.sh')).not.toEqual([]);
  });

  describe('shell scripts', () => {
    test.each([
      ['a command substitution', 'v="$(./tools/check.sh)"'],
      ['a condition', 'if ./tools/check.sh; then true; fi'],
      ['a subshell', '(./tools/check.sh)'],
    ])('follow a command in %s', (_, line) => {
      write('tools/check.sh', '#!/usr/bin/env bash\nsudo true\n');
      write('hook.sh', `#!/usr/bin/env bash\n${line}\n`);
      expect(offenders(root, 'hook.sh')).toEqual(['tools/check.sh']);
    });

    test('follow a runner behind a known wrapper and refuse one behind an unknown word', () => {
      write('tools/check.sh', '#!/usr/bin/env bash\nsudo true\n');
      write('hook.sh', '#!/usr/bin/env bash\ntimeout 300 ./tools/check.sh\n');
      expect(offenders(root, 'hook.sh')).toEqual(['tools/check.sh']);
      write('hook.sh', '#!/usr/bin/env bash\nwrap ./tools/check.sh\n');
      expect(() => offenders(root, 'hook.sh')).toThrow('cannot analyse "wrap ./tools/check.sh"');
    });

    test('keep a cd for the lines after it', () => {
      write('pkg/build.sh', '#!/usr/bin/env bash\ndocker build .\n');
      write('hook.sh', '#!/usr/bin/env bash\ncd pkg\n./build.sh\n');
      expect(offenders(root, 'hook.sh')).toEqual(['pkg/build.sh']);
    });

    test.each([
      ['a sourced path built from a variable', 'source "${DIR}/lib.sh"', 'cannot resolve "source "${DIR}/lib.sh""'],
      ['a cd to a variable', 'cd "$somewhere"', 'cannot follow "cd "$somewhere""'],
      ['eval', 'eval "$command"', 'cannot analyse "eval "$command""'],
    ])('refuse %s', (_, line, message) => {
      write('hook.sh', `#!/usr/bin/env bash\n${line}\n`);
      expect(() => offenders(root, 'hook.sh')).toThrow(message);
    });
  });

  describe('processes a reached module launches', () => {
    const LAUNCHER = "import { execSync } from 'node:child_process';\n";

    test('follows a helper script an imported module runs, and reports sudo in it (review M3)', () => {
      write('tools/lib/b.mjs', `${LAUNCHER}execSync('./tools/m3-helper.sh');\nexport const b = () => 1;\n`);
      write('tools/m3-helper.sh', '#!/usr/bin/env bash\nsudo true\n');
      expect(offenders(root, 'hook.sh')).toEqual(['tools/m3-helper.sh']);
    });

    test('refuses a command built at run time, naming the file and line', () => {
      write('tools/lib/b.mjs', `${LAUNCHER}const name = process.argv[2];\nexecSync(\`bun run \${name}\`);\n`);
      expect(() => offenders(root, 'hook.sh')).toThrow(/tools\/lib\/b\.mjs:3: execSync with a command that is not a literal/);
    });

    test('walks a launched command chain, cd included', () => {
      write('tools/lib/b.mjs', `${LAUNCHER}execSync('bun run inner && cd pkg && bun run build');\n`);
      const graph = scriptGraph(root, root, 'node tools/a.mjs');
      expect(graph.launches).toEqual([
        { at: 'tools/lib/b.mjs:2', cwd: '.', command: 'bun run inner && cd pkg && bun run build' },
      ]);
      expect(graph.commands).toContainEqual({ cwd: 'pkg', command: 'FOO=1 vite build --config vite.config.js' });
    });

    test('runs a launch in the cwd the module computes from its own location', () => {
      write(
        'tools/lib/b.mjs',
        "import { execFileSync } from 'node:child_process';\nimport path from 'node:path';\n" +
          "import { fileURLToPath } from 'node:url';\n" +
          "const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');\n" +
          "const SCRIPT = 'build';\n" +
          "execFileSync('bun', ['run', SCRIPT], { cwd: path.join(projectRoot, 'pkg'), stdio: 'inherit' });\n",
      );
      const graph = scriptGraph(root, root, 'node tools/a.mjs');
      expect(graph.launches).toEqual([{ at: 'tools/lib/b.mjs:6', cwd: 'pkg', command: 'bun run build' }]);
      expect(graph.files.map((f) => relative(root, f))).toContain('pkg/vite.config.js');
    });

    test('allows bunx of a declared dependency and refuses an undeclared one', () => {
      write('package.json', JSON.stringify({ devDependencies: { formatter: '1.0.0' }, scripts: {} }));
      expect(scriptGraph(root, root, 'bunx formatter --write x').files).toEqual([]);
      expect(() => scriptGraph(root, root, 'bunx stranger --write x')).toThrow('cannot analyse "bunx stranger --write x"');
    });
  });

  test('reports nothing for a clean tree', () => {
    expect(offenders(root, 'hook.sh')).toEqual([]);
  });
});
