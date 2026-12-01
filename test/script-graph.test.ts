import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { offenders } from './helpers/hook-privileges';
import { scriptGraph } from './helpers/script-graph';

// Issue #1526: the script walker behind the hook privilege guard
// (test/release-hook-privileges.test.ts), on small fixture repositories.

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
    write('node_modules/.bin/vite', ''); // an installed dependency's binary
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
    const graph = scriptGraph(root, root, 'bun run inner --verbose; true || node tools/a.mjs | true');
    expect(graph.files.map((f) => relative(root, f))).toEqual(['tools/a.mjs', 'tools/lib/b.mjs']);
  });

  test('follows extensionless and side-effect imports, not path-like string constants', () => {
    write('tools/a.mjs', "import { b } from './lib/b';\nimport './lib/setup.mjs';\nexport const DIST = './dist';\n");
    write('tools/lib/setup.mjs', 'export const ready = true;\n');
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

  test('resolves a .js import to its .ts source; imports in comments and strings are not code', () => {
    write(
      'tools/a.ts',
      "import type { T } from './lib/types.js';\n" +
        "/** @returns {import('./generated/in-a-comment.js').T} */\n" +
        "const code = `import x from './generated/in-a-string.js';`;\n",
    );
    write('tools/lib/types.ts', 'export type T = string;\n');
    expect(scriptGraph(root, root, 'bun tools/a.ts').files.map((f) => relative(root, f))).toEqual([
      'tools/a.ts',
      'tools/lib/types.ts',
    ]);
  });

  test('fails closed on an import it cannot resolve', () => {
    write('tools/a.mjs', "import { c } from './lib/missing';\n");
    expect(() => scriptGraph(root, root, 'node tools/a.mjs')).toThrow('cannot resolve ./lib/missing');
  });

  test.each(['./x.tsx', './x.jsx', './x.cts', './addon.node'])('refuses an import of %s, which it does not read', (specifier) => {
    write(`tools/${specifier.slice(2)}`, 'export {};\n');
    write('tools/a.mjs', `import x from '${specifier}';\n`);
    expect(() => scriptGraph(root, root, 'node tools/a.mjs')).toThrow('is loaded but is not a file the walker reads');
  });

  test('reads an imported .json file as data', () => {
    write('tools/data.json', '{}\n');
    write('tools/a.mjs', "import data from './data.json' with { type: 'json' };\n");
    expect(scriptGraph(root, root, 'node tools/a.mjs').files.map((f) => relative(root, f))).toEqual(['tools/a.mjs', 'tools/data.json']);
  });

  test('reads a sourced file as shell whatever its name', () => {
    write('tools/env', 'python3 x.py\n');
    write('hook.sh', '#!/usr/bin/env bash\nsource ./tools/env\n');
    expect(() => scriptGraph(root, root, './hook.sh')).toThrow('cannot analyse "python3 x.py"');
  });

  test('accepts only a plain name as a dependency binary', () => {
    write('node_modules/tools/evil', '');
    write('hook.sh', '#!/usr/bin/env bash\n../tools/evil\n');
    expect(() => scriptGraph(root, root, './hook.sh')).toThrow('cannot analyse "../tools/evil"');
  });

  test('allows bun install, which runs no repository script', () => {
    expect(scriptGraph(root, root, 'bun install --frozen-lockfile --ignore-scripts').files).toEqual([]);
  });

  test('allows bunx of a declared dependency and refuses an undeclared one', () => {
    write('package.json', JSON.stringify({ devDependencies: { formatter: '1.0.0' }, scripts: {} }));
    expect(scriptGraph(root, root, 'bunx formatter --write x').files).toEqual([]);
    expect(() => scriptGraph(root, root, 'bunx stranger --write x')).toThrow('cannot analyse "bunx stranger --write x"');
  });

  describe('workspace packages', () => {
    beforeEach(() => {
      write('package.json', JSON.stringify({ workspaces: ['packages/*'], scripts: {} }));
      write(
        'packages/core/package.json',
        JSON.stringify({ name: '@acme/core', exports: { '.': { import: './dist/index.js' }, './tokens': './dist/tokens.js' } }),
      );
      write('packages/core/dist/index.js', "export { tokens } from './tokens.js';\n");
      write('packages/core/dist/tokens.js', 'export const tokens = {};\n');
    });

    test('follows a bare import of one through its exports', () => {
      write('tools/a.mjs', "import { tokens } from '@acme/core';\nimport '@acme/core/tokens';\n");
      expect(scriptGraph(root, root, 'node tools/a.mjs').files.map((f) => relative(root, f))).toEqual([
        'packages/core/dist/index.js',
        'packages/core/dist/tokens.js',
        'tools/a.mjs',
      ]);
    });

    test('refuses a subpath it does not export, or one not built yet', () => {
      write('tools/a.mjs', "import x from '@acme/core/private';\n");
      expect(() => scriptGraph(root, root, 'node tools/a.mjs')).toThrow('cannot resolve @acme/core/private: no built export ./private');
      write('tools/a.mjs', "import x from '@acme/core';\n");
      write('packages/core/package.json', JSON.stringify({ name: '@acme/core', exports: { '.': './dist/missing.js' } }));
      expect(() => scriptGraph(root, root, 'node tools/a.mjs')).toThrow('no built export .');
    });

    test('refuses a bare package that is neither a workspace nor allowed', () => {
      write('tools/a.mjs', "import x from '@other/core';\n");
      expect(() => scriptGraph(root, root, 'node tools/a.mjs')).toThrow('module "@other/core" is not in the allowed set');
    });
  });

  test('walks every runner-led line of a hook, not only bun and node', () => {
    write('tools/check.sh', '#!/usr/bin/env bash\necho "would run sudo"\n');
    write('hook.sh', '#!/usr/bin/env bash\n./tools/check.sh\nbun run build\n');
    expect(offenders(root, 'hook.sh')).toEqual(['tools/check.sh']);
  });

  test.each([
    ['the hook itself', 'hook.sh', '#!/usr/bin/env bash\necho "would run sudo"\nbun run build\n', 'hook.sh'],
    [
      'a package.json script',
      'package.json',
      JSON.stringify({ scripts: { build: 'bun run inner', inner: 'echo docker run x' } }),
      '.: echo docker run x',
    ],
    ['an imported module', 'tools/lib/b.mjs', "const note = 'needs sudo';\n", 'tools/lib/b.mjs'],
    ['a sub-package config', 'pkg/vite.config.js', '// spawns podman\n', 'pkg/vite.config.js'],
  ])('reports sudo or a container runtime in %s, and only there', (_, path, content, expected) => {
    write(path, content);
    expect(offenders(root, 'hook.sh')).toEqual([expected]);
  });

  describe('shell scripts', () => {
    test.each([
      ['a command substitution', 'v="$(./tools/check.sh)"'],
      ['a condition', 'if ./tools/check.sh; then true; fi'],
      ['a subshell', '(./tools/check.sh)'],
      ['an if on a [[ ]] test holding a substitution', 'if [[ "$(jq -r .draft f.json)" != "false" ]]; then\n  ./tools/check.sh\nfi'],
    ])('follow a command in %s', (_, line) => {
      write('tools/check.sh', '#!/usr/bin/env bash\necho "would run sudo"\n');
      write('hook.sh', `#!/usr/bin/env bash\n${line}\n`);
      expect(offenders(root, 'hook.sh')).toEqual(['tools/check.sh']);
    });

    test('follow a script behind a known wrapper, and refuse an unknown command', () => {
      write('tools/check.sh', '#!/usr/bin/env bash\necho "would run sudo"\n');
      write('hook.sh', '#!/usr/bin/env bash\ntimeout 300 ./tools/check.sh\n');
      expect(offenders(root, 'hook.sh')).toEqual(['tools/check.sh']);
      write('hook.sh', '#!/usr/bin/env bash\nwrap ./tools/check.sh\n');
      expect(() => offenders(root, 'hook.sh')).toThrow('cannot analyse "wrap ./tools/check.sh"');
      write('hook.sh', '#!/usr/bin/env bash\nwrap -q bun run build\n');
      expect(() => offenders(root, 'hook.sh')).toThrow('cannot analyse "wrap -q bun run build"');
    });

    test('ignore runner names inside quoted text', () => {
      write('hook.sh', '#!/usr/bin/env bash\necho "run bun or node by hand"\n');
      expect(offenders(root, 'hook.sh')).toEqual([]);
    });

    test('accept a cd to a ./ path, a lookup of a runner and copies of ./ files', () => {
      write('pkg/build.sh', '#!/usr/bin/env bash\necho "would run docker build"\n');
      write('hook.sh', '#!/usr/bin/env bash\ncommand -v bun\ncp ./a.json ./b.json\ncd ./pkg\n./build.sh\n');
      expect(offenders(root, 'hook.sh')).toEqual(['pkg/build.sh']);
    });

    test.each([
      ['an interpreter the walker does not follow', 'python3 tools/build.py'],
      ['a build tool', 'make release'],
      ['sudo', 'sudo true'],
      ['eval', 'eval "$command"'],
      ['a case statement', 'case "$1" in'],
      ['xargs', 'xargs ./tools/check.sh'],
      ['a command named through a variable', '"${DIR}/build.sh" --all'],
    ])('refuse %s, which is not on the command allowlist', (_, line) => {
      write('hook.sh', `#!/usr/bin/env bash\n${line}\n`);
      expect(() => offenders(root, 'hook.sh')).toThrow(`cannot analyse "${line}"`);
    });

    test('accept the script\'s own functions, builtins and an installed dependency binary', () => {
      write('hook.sh', '#!/usr/bin/env bash\nfail() {\n  echo "$*" >&2\n  exit 1\n}\n[[ -f x || -f y ]] || fail "missing"\nvite build\n');
      expect(offenders(root, 'hook.sh')).toEqual([]);
    });

    test('skip a heredoc body, backticks included', () => {
      write('hook.sh', "#!/usr/bin/env bash\ncat <<'EOF' > /dev/null\n`make` and sudo\nEOF\nbun run build\n");
      expect(() => offenders(root, 'hook.sh')).toThrow('cannot analyse "cat <<\'EOF\' > /dev/null"');
      write('hook.sh', "#!/usr/bin/env bash\necho <<'EOF' > /dev/null\n`make` or python3 x.py\nEOF\nbun run build\n");
      expect(offenders(root, 'hook.sh')).toEqual([]);
    });

    test('keep a cd made in a sourced file for the lines after the source', () => {
      write('tools/enter.sh', 'cd pkg\n');
      write('pkg/build.sh', '#!/usr/bin/env bash\necho "would run docker build"\n');
      write('hook.sh', '#!/usr/bin/env bash\nsource ./tools/enter.sh\n./build.sh\n');
      expect(offenders(root, 'hook.sh')).toEqual(['pkg/build.sh']);
    });

    test('reach the commands of an if on a [[ ]] test holding a substitution', () => {
      const probe = 'if [[ "$(jq -r .draft f.json)" != "false" ]]; then sudo true; fi';
      write('hook.sh', `#!/usr/bin/env bash\n${probe}\n`);
      expect(() => offenders(root, 'hook.sh')).toThrow('cannot analyse "sudo true"');
      write('package.json', JSON.stringify({ scripts: { build: probe } }));
      expect(() => scriptGraph(root, root, 'bun run build')).toThrow('cannot analyse "sudo true"');
      write('hook.sh', '#!/usr/bin/env bash\nif [[ -n "$(jq -r .draft f.json)" ]]; then\n  ./tools/run.sh\nfi\n');
      expect(() => offenders(root, 'hook.sh')).toThrow('cannot analyse "./tools/run.sh"');
    });

    test('keep a cd for the lines after it', () => {
      write('pkg/build.sh', '#!/usr/bin/env bash\necho "would run docker build"\n');
      write('hook.sh', '#!/usr/bin/env bash\ncd pkg\n./build.sh\n');
      expect(offenders(root, 'hook.sh')).toEqual(['pkg/build.sh']);
    });

    test.each([
      ['a sourced path built from a variable', 'source "${DIR}/lib.sh"', 'cannot resolve "source "${DIR}/lib.sh""'],
      ['a cd to a variable', 'cd "$somewhere"', 'cannot follow "cd "$somewhere""'],
    ])('refuse %s', (_, line, message) => {
      write('hook.sh', `#!/usr/bin/env bash\n${line}\n`);
      expect(() => offenders(root, 'hook.sh')).toThrow(message);
    });
  });

  describe('processes a reached module launches', () => {
    const LAUNCHER = "import { execSync } from 'node:child_process';\n";

    test('follows a helper script an imported module runs, and reports sudo in it (review M3)', () => {
      write('tools/lib/b.mjs', `${LAUNCHER}execSync('./tools/m3-helper.sh');\nexport const b = () => 1;\n`);
      write('tools/m3-helper.sh', '#!/usr/bin/env bash\necho "would run sudo"\n');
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

  });

  test('reports nothing for a clean tree', () => {
    expect(offenders(root, 'hook.sh')).toEqual([]);
  });
});
