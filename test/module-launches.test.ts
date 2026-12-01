import { describe, expect, test } from 'vitest';
import { moduleLaunches } from './helpers/module-launches';

// Issue #1526, review round 2: the script walker must follow the processes a
// module launches and refuse any it cannot resolve from the source.

const FILE = '/repo/scripts/tool.mjs';
const IMPORT = "import { exec, execSync, execFileSync, spawn } from 'node:child_process';\n";

describe('moduleLaunches', () => {
  test('reads literal commands, argument lists and module-level constants', () => {
    const text =
      IMPORT +
      "const TARGET = 'src/out.ts';\n" +
      "execSync('bun run build:core', { stdio: 'inherit' });\n" +
      "execFileSync('bunx', ['oxfmt', '--write', TARGET], { stdio: 'inherit' });\n" +
      "spawn(\"node\", ['scripts/x.mjs']);\n";
    expect(moduleLaunches(FILE, text)).toEqual([
      { line: 3, command: 'bun run build:core', cwd: undefined },
      { line: 4, command: 'bunx oxfmt --write src/out.ts', cwd: undefined },
      { line: 5, command: 'node scripts/x.mjs', cwd: undefined },
    ]);
  });

  test('evaluates a cwd computed from import.meta.url, dirname, join and resolve', () => {
    const text =
      IMPORT +
      "const __dirname = dirname(fileURLToPath(import.meta.url));\n" +
      "const projectRoot = join(__dirname, '..');\n" +
      "execSync('bun run a', { cwd: resolve(projectRoot, 'pkg') });\n" +
      "const cwd = projectRoot;\n" +
      "execSync('bun run b', { cwd });\n";
    expect(moduleLaunches(FILE, text).map((l) => l.cwd)).toEqual(['/repo/pkg', '/repo']);
  });

  test('follows an aliased import', () => {
    const text = "import { execSync as run } from 'node:child_process';\nrun('bun run a');\n";
    expect(moduleLaunches(FILE, text)).toEqual([{ line: 2, command: 'bun run a', cwd: undefined }]);
  });

  test('ignores mentions in comments and strings, and a .exec method while exec is imported', () => {
    const text =
      IMPORT +
      '// execSync(`anything ${x}`) in a comment, not Bun.spawn or from "bun"\n' +
      "const help = 'call execSync(cmd) to run';\n" +
      'const m = /x/.exec(help);\n';
    expect(moduleLaunches(FILE, text)).toEqual([]);
  });

  test('accepts a type-only child_process import', () => {
    expect(moduleLaunches(FILE, "import { type ChildProcess, execSync } from 'node:child_process';\n")).toEqual([]);
  });

  test('reads options with comments and a cwd after them', () => {
    const text = `${IMPORT}const pkg = '/repo/pkg';\nexecSync('bun run a', {\n  // the package\n  cwd: pkg,\n});\n`;
    expect(moduleLaunches(FILE, text)).toEqual([{ line: 3, command: 'bun run a', cwd: '/repo/pkg' }]);
  });

  test.each([
    ['a quote inside a regex', "const Q = /'/; execSync('bun run a');\n"],
    ['an escaped slash pair inside a regex', "const P = /\\.\\.\\/dist\\//g; execSync('bun run a');\n"],
    ['a character class holding a slash', "const C = /[/']/; execSync('bun run a');\n"],
    ['a template expression', "const s = `x ${execSync('bun run a')} y`;\n"],
  ])('finds a launch after or inside %s', (_, body) => {
    expect(moduleLaunches(FILE, `${IMPORT}${body}`).map((l) => l.command)).toEqual(['bun run a']);
  });

  test('tells division from a regular expression', () => {
    expect(moduleLaunches(FILE, `${IMPORT}const r = a / b; execSync('bun run a'); const s = c / d;\n`)).toHaveLength(1);
  });

  test.each([
    ['a template with interpolation', 'execSync(`bun run ${name}`);', /tool\.mjs:2: execSync with a command that is not a literal/],
    ['a variable command', 'const c = pick();\nexecSync(c);', /tool\.mjs:3: execSync with a command that is not a literal: c/],
    ['a computed argument', "execFileSync('bun', ['run', pick()]);", /execFileSync with an argument that is not a literal: pick\(\)/],
    ['an unresolvable cwd', "execSync('bun run a', { cwd: process.cwd() });", /execSync with a cwd that is not a literal/],
    ['options in a variable', "const o = {};\nexecSync('bun run a', o);", /execSync with options that are not an object literal/],
    ['a launcher passed around', 'const run = execSync;\nrun("x");', /tool\.mjs:2: execSync is used other than by a direct call/],
    ['a computed cwd key', "execSync('bun run a', { ['cwd']: '/repo' });", /execSync with a cwd that is not a plain property/],
    [
      'a constant shadowed by a local',
      "const T = 'a';\nfunction f() {\n  const T = pick();\n  execSync(T);\n}",
      /execSync with a command that is not a literal: T/,
    ],
    ['a constant shadowed by a parameter', "const T = 'a';\nconst f = (T) => execSync(T);", /not a literal: T/],
    ['a reassigned constant', "const T = 'a';\nfunction f() {\n  T = pick();\n}\nexecSync(T);", /not a literal: T/],
    ['a non-const binding', "let T = 'a';\nexecSync(T);", /not a literal: T/],
    [
      'a declaration that only exists in generated source',
      "const generated = `\nconst T = 'a';\n`;\nexecSync(T);",
      /not a literal: T/,
    ],
  ])('refuses %s', (_, body, message) => {
    expect(() => moduleLaunches(FILE, `${IMPORT}${body}\n`)).toThrow(message);
  });

  test.each([
    ['a namespace import', "import * as cp from 'node:child_process';\ncp.execSync('x');\n"],
    ['a default import', "import cp from 'child_process';\n"],
    ['require', "const cp = require('child_process');\n"],
    ['a dynamic import', "const cp = await import('node:child_process');\n"],
    ['a default import beside named ones', "import cp, { execSync } from 'node:child_process';\ncp.execSync('x');\n"],
  ])('refuses child_process through %s', (_, text) => {
    expect(() => moduleLaunches(FILE, text)).toThrow('child_process is used other than through named imports');
  });

  test.each([
    ['fork', "import { fork } from 'node:child_process';\nfork('./worker.mjs');\n", 'child_process fork cannot be analysed'],
    ['an aliased fork', "import { execSync, fork as f } from 'child_process';\n", 'child_process fork cannot be analysed'],
  ])('refuses any other named child_process import: %s', (_, text, message) => {
    expect(() => moduleLaunches(FILE, text)).toThrow(message);
  });

  test.each([
    ['Bun.spawn', "Bun.spawn(['ls']);\n"],
    ['Bun shell', "import { $ } from 'bun';\nawait $`ls`;\n"],
    ['Bun.$ without an import', 'await Bun.$`ls`;\n'],
  ])("refuses Bun's process API (%s)", (_, text) => {
    expect(() => moduleLaunches(FILE, text)).toThrow("Bun's process API cannot be analysed");
  });
});
