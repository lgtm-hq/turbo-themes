import { describe, expect, test } from 'vitest';
import { analyseModule } from './helpers/module-analysis';

// Issue #1526, review round 3: a reached module is accepted only when every
// way it could load code or start a process is in a form the walker reads
// (an allowlist); each refused form below must fail the walk.

const FILE = '/repo/scripts/tool.mjs';
const LAUNCH = "import { exec, execSync, execFileSync, spawn } from 'node:child_process';\n";
const WORKSPACE = new Set(['@acme/core']);

const analyse = (text: string) => analyseModule(FILE, text, WORKSPACE);

describe('analyseModule: module loading', () => {
  test('returns relative and workspace specifiers to follow, from every loading form', () => {
    const text =
      "import a from './a.mjs';\n" +
      "import { b } from '../b.js';\n" +
      "import './side-effect.mjs';\n" +
      "export { c } from './c.mjs';\n" +
      "import { tokens } from '@acme/core/tokens';\n" +
      "const d = await import('./d.mjs');\n" +
      "const e = await import(`./e.json`, { with: { type: 'json' } });\n" +
      "const f = require('./f.cjs');\n" +
      'const here = import.meta.url;\n';
    expect([...analyse(text).imports].sort()).toEqual(
      ['./a.mjs', '../b.js', './side-effect.mjs', './c.mjs', '@acme/core/tokens', './d.mjs', './e.json', './f.cjs'].sort(),
    );
  });

  test.each([
    ['node: built-ins', "import fs from 'node:fs';\nimport { join } from 'node:path';\n"],
    ['bare built-ins', "import path from 'path';\nimport { createHash } from 'crypto';\n"],
    ['allowed packages and their subpaths', "import Ajv from 'ajv/dist/2020.js';\nimport StyleDictionary from 'style-dictionary';\n"],
    ['type-only child_process names', "import { type ChildProcess, execSync } from 'node:child_process';\n"],
    ['a type-only child_process clause', "import type { SpawnOptions } from 'node:child_process';\n"],
    ['import.meta url, dirname and filename', 'const a = import.meta.url;\nconst b = import.meta.dirname;\nconst c = import.meta.filename;\n'],
    ['process properties and typeof process', "const prod = typeof process !== 'undefined' && process.env.NODE_ENV === 'production';\n"],
    ['loading forms inside comments, strings and generated source', "// import x from 'bun';\nconst s = `import y from 'worker_threads';`;\n"],
  ])('accepts %s', (_, text) => {
    expect(analyse(text).imports).toEqual([]);
  });

  test.each([
    // The reviewer cases, verbatim.
    ["require('child' + '_process')", "const cp = require('child' + '_process');", 'not a plain string literal'],
    ["require('bun').spawnSync([...])", "require('bun').spawnSync(['ls']);", 'module "bun" is not in the allowed set'],
    [
      "await import(['node:child','process'].join('_'))",
      "await import(['node:child','process'].join('_'));",
      'not a plain string literal',
    ],
    ["'child_process' required", "const cp = require('child_process');", 'read only as a named import of its launchers'],
    ["process.binding('spawn_sync')", "process.binding('spawn_sync');", 'process bindings are not read'],
    ["globalThis['B'+'un']", "globalThis['B' + 'un'].spawnSync(['ls']);", 'the global object is not read'],
    ['node:worker_threads', "import { Worker } from 'node:worker_threads';", 'Worker is not read'],
    ['Bun["spawnSync"](...)', 'Bun["spawnSync"](["ls"]);', 'the Bun global is not read'],
    ['destructured Bun', 'const { spawnSync } = Bun;', 'the Bun global is not read'],
    ['a computed import()', "const p = './x.mjs';\nawait import(p);", 'not a plain string literal'],
    // Other forms outside the allowlist.
    ['a template with a substitution', 'await import(`./${name}.mjs`);', 'not a plain string literal'],
    ['an escape in a specifier', "import x from './a\\u002emjs';", 'not a plain string literal'],
    ['an unknown package', "import x from 'left-pad';", 'module "left-pad" is not in the allowed set'],
    ['the module module', "import { createRequire } from 'node:module';", 'createRequire is not read'],
    ['a bare module that is not allowed', "import x from 'node:vm';", 'module "node:vm" is not in the allowed set'],
    ['import of bun', "import { $ } from 'bun';", 'module "bun" is not in the allowed set'],
    ['aliased Bun', 'const B = Bun;', 'the Bun global is not read'],
    ['global.process', 'global.process.binding("x");', 'the global object is not read'],
    ['process[...]', "process['binding']('x');", 'process bindings are not read'],
    ['eval', "eval('1');", 'code built from strings is not read'],
    ['new Function', "new Function('return 1')();", 'code built from strings is not read'],
    ['require passed around', 'const r = require;', 'require is used other than by a direct call'],
    ['a default child_process import', "import cp from 'node:child_process';", 'read only as a named import of its launchers'],
    ['a namespace child_process import', "import * as cp from 'node:child_process';", 'read only as a named import of its launchers'],
    ['a mixed child_process import', "import cp, { execSync } from 'node:child_process';", 'read only as a named import of its launchers'],
    ['a dynamic child_process import', "await import('node:child_process');", 'read only as a named import of its launchers'],
    ['a re-export of child_process', "export { execSync } from 'node:child_process';", 'read only as a named import of its launchers'],
    ['fork', "import { fork } from 'node:child_process';", 'child_process fork is not read'],
    // Round 4 probes.
    ['import.meta.resolve', "import.meta.resolve('./x.mjs');", 'import.meta is read only as url, dirname or filename'],
    ['import.meta passed around', "const m = import.meta;\nm.resolve('./x.mjs');", 'import.meta is read only as url, dirname or filename'],
    ['module.require', "module.require('child_process');", 'a .require( member call is not read'],
    ['process.getBuiltinModule', "process.getBuiltinModule('child_process');", 'process bindings are not read'],
    ['new Worker', "new Worker('./w.mjs');", 'Worker is not read'],
    ['globalThis aliased', "const g = globalThis;\ng.Bun.spawnSync(['ls']);", 'the global object is not read'],
    ['an escaped require', "\\u0072equire('child_process');", 'an escape in an identifier is not read'],
    ['an escaped Bun', "B\\u0075n.spawnSync(['ls']);", 'an escape in an identifier is not read'],
    ['a worker_threads namespace import', "import * as wt from 'node:worker_threads';", 'module "node:worker_threads" is not in the allowed set'],
    ['destructured process', 'const { getBuiltinModule } = process;', 'process is read only through a property access or typeof'],
    ['aliased process', "const p = process;\np.getBuiltinModule('node:child_process');", 'process is read only through a property access or typeof'],
    ['an export-from that does not start its line', "const v = 1; export * from './launcher.mjs';", 'a module loading form the walker does not read'],
    ['an import-from that does not start its line', "const v = 1; import x from './x.mjs';", 'a module loading form the walker does not read'],
  ])('refuses %s', (_, text, message) => {
    expect(() => analyse(`${text}\n`)).toThrow(message);
  });

  test('names the file and line of a refused form', () => {
    expect(() => analyse("const ok = 1;\nawait import(name);\n")).toThrow(`${FILE}:2: a module specifier that is not a plain string literal`);
  });
});

describe('analyseModule: launches', () => {
  test('reads literal commands, argument lists and module-level constants', () => {
    const text =
      LAUNCH +
      "const TARGET = 'src/out.ts';\n" +
      "execSync('bun run build:core', { stdio: 'inherit' });\n" +
      "execFileSync('bunx', ['oxfmt', '--write', TARGET], { stdio: 'inherit' });\n" +
      "spawn('node', ['scripts/x.mjs', 'two words']);\n" +
      "exec('bun run a', (error) => { if (error) throw error; });\n";
    expect(analyse(text).launches).toEqual([
      { line: 3, command: 'bun run build:core', cwd: undefined },
      { line: 4, command: 'bunx oxfmt --write src/out.ts', cwd: undefined },
      { line: 5, command: "node scripts/x.mjs 'two words'", cwd: undefined },
      { line: 6, command: 'bun run a', cwd: undefined },
    ]);
  });

  test('evaluates a cwd computed from import.meta.url, dirname, join and resolve', () => {
    const text =
      LAUNCH +
      'const __dirname = dirname(fileURLToPath(import.meta.url));\n' +
      "const projectRoot = join(__dirname, '..');\n" +
      "execSync('bun run a', { cwd: resolve(projectRoot, 'pkg') });\n" +
      'const cwd = projectRoot;\n' +
      "execSync('bun run b', {\n  // shorthand, after a comment\n  cwd,\n});\n";
    expect(analyse(text).launches.map((l) => l.cwd)).toEqual(['/repo/pkg', '/repo']);
  });

  test('keeps a constant that only appears in if, for and switch heads', () => {
    const text = `${LAUNCH}const R = '/repo';\nif (R) {}\nfor (const x of [R]) {}\nswitch (R) {}\nexecSync('bun run a', { cwd: R });\n`;
    expect(analyse(text).launches.map((l) => l.cwd)).toEqual(['/repo']);
  });

  test('follows an aliased launcher and ignores a .exec method or mentions in strings', () => {
    const text =
      "import { execSync as run } from 'node:child_process';\nrun('bun run a');\n" +
      "const help = 'call run(cmd)';\nconst m = /x/.exec(help);\n";
    expect(analyse(text).launches).toEqual([{ line: 2, command: 'bun run a', cwd: undefined }]);
  });

  test.each([
    // The reviewer cases, verbatim.
    ['{ ...opts }', "execSync('bun run a', { ...opts });", 'an option that is not a plain property: ...opts'],
    ['a duplicated cwd', "execSync('bun run a', { cwd: '/repo', cwd: process.env.OTHER });", 'option cwd given twice'],
    // Other forms outside the allowlist.
    ['a computed option key', "execSync('bun run a', { ['cwd']: '/repo' });", "an option that is not a plain property: ['cwd']"],
    ['a non-literal cwd', "execSync('bun run a', { cwd: process.cwd() });", 'a cwd that is not a literal'],
    ['an option that is not read', "execSync('bun run a', { env: { PATH: '/x' } });", 'option env, which is not read'],
    ['options in a variable', "execSync('bun run a', opts);", 'options that are not an object literal'],
    ['a command built at run time', 'execSync(`bun run ${name}`);', 'a command that is not a literal'],
    ['a computed argument', "execFileSync('bun', ['run', pick()]);", 'an argument that is not a literal: pick()'],
    ['a launcher passed around', 'const run = execSync;', 'execSync is used other than by a direct call'],
    ['a constant shadowed by a local', "const T = 'a';\nfunction f() {\n  const T = pick();\n  execSync(T);\n}", 'not a literal: T'],
    ['a constant shadowed by a parameter', "const T = 'a';\nconst f = (T) => execSync(T);", 'not a literal: T'],
    [
      'a parameter beside a parenthesised one',
      "const T = 'bun run a';\nexport function f(T: string, make: () => void) { execSync(T); }",
      'not a literal: T',
    ],
    ['an arrow parameter beside a call default', "const T = 'bun run a';\nconst f = (T, cb = g()) => execSync(T);", 'not a literal: T'],
    ['a parameter beside a nested call default', "const T = 'echo safe'; function f(T, cb = g(h())) { execSync(T); }", 'not a literal: T'],
    ['a parameter beside a nested call default, on its own line', "const T = 'echo safe';\nfunction f(T, cb = g(h())) { execSync(T); }", 'not a literal: T'],
    ['an arrow parameter beside a deeper default', "const T = 'echo safe';\nconst f = (T, cb = g(h(i(j())))) => execSync(T);", 'not a literal: T'],
    ['a method parameter beside a nested default', "const T = 'echo safe';\nconst o = { m(T, cb = g(h())) { execSync(T); } };", 'not a literal: T'],
    ['a reassigned constant', "const T = 'a';\nfunction f() {\n  T = pick();\n}\nexecSync(T);", 'not a literal: T'],
    ['a declaration that only exists in generated source', "const g = `\nconst T = 'a';\n`;\nexecSync(T);", 'not a literal: T'],
    ['a relative cwd', "execSync('bun run a', { cwd: 'packages/css' });", 'a cwd that is not absolute: packages/css'],
    ['a constant derived from a shadowed one', "const R = '/repo';\nconst P = join(R, 'pkg');\nfunction f(R) {}\nexecSync('bun run a', { cwd: P });", 'a cwd that is not a literal: P'],
    ['a constant shadowed by destructuring', "const T = 'a';\nconst { T: U, T } = pick();\nexecSync(T);", 'not a literal: T'],
    ['a constant shadowed by a catch binding', "const T = 'a';\ntry { go(); } catch (T) { execSync(T); }", 'not a literal: T'],
  ])('refuses %s', (_, body, message) => {
    expect(() => analyse(`${LAUNCH}${body}\n`)).toThrow(message);
  });

  test.each([
    ['a quote inside a regex', "const Q = /'/; execSync('bun run a');\n"],
    ['an escaped slash pair inside a regex', "const P = /\\.\\.\\/dist\\//g; execSync('bun run a');\n"],
    ['a character class holding a slash', "const C = /[/']/; execSync('bun run a');\n"],
    ['a template expression', "const s = `x ${execSync('bun run a')} y`;\n"],
    ['a division before and after', "const r = a / b; execSync('bun run a'); const s = c / d;\n"],
  ])('finds the launch around %s', (_, body) => {
    expect(analyse(`${LAUNCH}${body}`).launches.map((l) => l.command)).toEqual(['bun run a']);
  });
});
