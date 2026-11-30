import { posix } from 'node:path';

/**
 * Browser-automation entry-point audit (#1478, #1509, #1516).
 *
 * The isolation itself is enforced in the browser: the Playwright configs
 * launch Chromium so it resolves no host but the test server, however a
 * test opens its page (`helpers/isolated-browser.ts`). This audit is the
 * second line. It keeps every Playwright config on the list and on the
 * isolating launch options, keeps external suites opt-in, and flags code
 * that opens a browser outside the fixtures.
 *
 * Any source file that names a browser-automation package in a string
 * literal (static import, re-export, `require`, dynamic import, any
 * subpath) must be on an explicit allowlist that states its role, and each
 * role is then checked. A specifier built at runtime is not seen here;
 * inside a Playwright run the launch-level block still covers it.
 */

/** Role of a file on the entry-point allowlist. */
export type EntryPointRole =
  /** Defines the `test` every isolated spec uses and isolates its context. */
  | { readonly role: 'isolating-fixture' }
  /**
   * A Playwright config. Every spec under `testDir` (relative to the
   * config) must take `test` from one of `fixtures`: an isolating fixture,
   * or a module that re-exports `test` from one.
   */
  | { readonly role: 'config'; readonly testDir: string; readonly fixtures: readonly string[] }
  /** Imports only types and `expect` from `@playwright/test`. */
  | { readonly role: 'helper' }
  /** Starts the Playwright CLI with the listed config. */
  | { readonly role: 'runner'; readonly config: string }
  /** Exists to reach third-party hosts; must be opt-in (`RUN_EXTERNAL`). */
  | { readonly role: 'external'; readonly reason: string }
  /** This audit and its tests; they may name the packages. */
  | { readonly role: 'guard' }
  /**
   * Sample code for the audit's own tests. Only `SAMPLES_FILE` may have
   * this role. Its string literals (the samples) are left out of the
   * command and own-browser scans; its code is scanned like any file.
   */
  | { readonly role: 'samples' };

/** The one file that may hold sample code. */
export const SAMPLES_FILE = 'e2e/helpers/entry-point-samples.ts';

export type EntryPointAllowlist = Readonly<Record<string, EntryPointRole>>;

/** Files whose package references count, by extension. */
export const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/;

/** Text files scanned for Playwright CLI invocations. */
export const TEXT_FILE =
  /(?:\.(?:[cm]?[jt]sx?|json|ya?ml|sh|bash|md|toml|mk)|(?:^|\/)(?:Makefile|Dockerfile|Rakefile))$/;

/**
 * Text files that run commands (workflows, package scripts, shell, make,
 * Docker) but are not source files. Code inlined there, such as
 * `node -e "..."`, is not seen by the source-file checks.
 */
const COMMAND_FILE =
  /(?:\.(?:json|ya?ml|sh|bash|toml|mk)|(?:^|\/)(?:Makefile|Dockerfile|Rakefile))$/;

/** A string literal naming a browser-automation package or one of its subpaths. */
const PACKAGE_REFERENCE =
  /(['"`])((?:@playwright\/[\w.-]+|playwright(?:-core)?|puppeteer(?:-core)?)(?:\/[^'"`\s]*)?)\1/g;

/** Static `import ... from '@playwright/test'` with a named-binding list. */
const NAMED_PLAYWRIGHT_IMPORT =
  /import\s+(type\s+)?\{([^}]*)\}\s*from\s*(['"])@playwright\/test\3/g;

/** Any file name Playwright would treat as a config by default. */
const PLAYWRIGHT_CONFIG_NAME = /(?:^|\/)playwright[^/]*\.config\.[cm]?[jt]s$/;

/**
 * A Playwright test-runner invocation, shell form (`playwright test ...`)
 * or argument-array form (`'playwright', 'test', ...`). Group 1 is the rest
 * of the line, where its arguments are.
 */
const CLI_INVOCATION = /playwright['"]?\s*,?\s*['"]?test\b(.*)$/;

/**
 * A `--config` / `-c` argument, in a shell line (`--config x`,
 * `--config=x`) or an argument array (`'--config', 'x'`).
 */
const CLI_CONFIG_ARG =
  /(?:--config|(?:^|[\s'"])-c)(?:=|['"]?\s*,\s*['"]?|\s+)['"]?([^\s'",)\]]+)/g;

/**
 * A Playwright CLI command that opens a browser outside the test runner,
 * and so outside every config's isolating launch options.
 */
const BROWSER_CLI = /playwright['"]?\s*,?\s*['"]?(?:screenshot|pdf|open|codegen|cr|ff|wk)\b/;

/** Files Playwright's default `testMatch` runs. */
const SPEC_FILE = /\.(?:spec|test)\.[cm]?[jt]sx?$/;

/**
 * Code that opens its own browser, context or page, under any receiver
 * name (including one called `context`), bypasses the isolating
 * fixture's route.
 */
const OWN_CONTEXT =
  /\.\s*newContext\s*\(|\.\s*newPage\s*\(|\blaunchPersistentContext\s*\(|\.\s*launch(?:Server)?\s*\(|\.\s*connect(?:OverCDP)?\s*\(/;

/** A `testDir` in a config, anywhere (top level or in a project). */
const TEST_DIR = /\btestDir\s*:\s*(['"`])([^'"`]+)\1/g;

/**
 * Source with comments removed and every string literal emptied, so only
 * code is left. Regular-expression literals are not recognised.
 *
 * @param source - JavaScript or TypeScript source.
 * @returns The code, with the same line breaks.
 */
export function codeOnly(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const char = source[i] ?? '';
    const next = source[i + 1];
    if (char === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += source.slice(i, stop).replace(/[^\n]/g, '');
      i = stop;
    } else if (char === "'" || char === '"' || char === '`') {
      let j = i + 1;
      while (j < source.length && source[j] !== char) j += source[j] === '\\' ? 2 : 1;
      out += char + source.slice(i + 1, j).replace(/[^\n]/g, '') + char;
      i = j + 1;
    } else {
      out += char;
      i += 1;
    }
  }
  return out;
}

/**
 * Lists the bindings of a named import or export clause.
 *
 * @param clause - Text between the braces.
 * @returns Each binding as `{ imported, typeOnly }`.
 */
function bindings(clause: string): { imported: string; typeOnly: boolean }[] {
  return clause
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const typeOnly = /^type\s/.test(part);
      const imported = part.replace(/^type\s+/, '').split(/\s+as\s+/)[0]?.trim() ?? '';
      return { imported, typeOnly };
    });
}

/**
 * Resolves a relative module specifier against the importing file.
 *
 * @param from - Importing file, repository-relative.
 * @param specifier - Module specifier.
 * @param files - Repository files.
 * @returns The resolved file, or undefined for bare or unresolved specifiers.
 */
function resolve(
  from: string,
  specifier: string,
  files: ReadonlyMap<string, string>
): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const base = posix.normalize(posix.join(posix.dirname(from), specifier)).replace(/\.js$/, '');
  return [base, `${base}.ts`, `${base}.mts`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`].find(
    (candidate) => files.has(candidate)
  );
}

/**
 * Modules a file takes the `test` binding from, by static import or re-export.
 *
 * @param file - File path.
 * @param source - File contents.
 * @param files - Repository files.
 * @returns Resolved module paths (bare specifiers are kept as written).
 */
function testSources(file: string, source: string, files: ReadonlyMap<string, string>): string[] {
  const clauses = source.matchAll(/(?:import|export)\s*\{([^}]*)\}\s*from\s*(['"])([^'"]+)\2/g);
  return [...clauses]
    .filter(([, clause = '']) =>
      bindings(clause).some(({ imported, typeOnly }) => imported === 'test' && !typeOnly)
    )
    .map(([, , , specifier = '']) => resolve(file, specifier, files) ?? specifier);
}

/**
 * Audits every browser-automation entry point in a set of files.
 *
 * @param files - Repository files (forward-slash paths) and their contents.
 * @param allowlist - Entry-point allowlist.
 * @returns Problems found; empty when every entry point is isolated or
 *   documented as external.
 */
export function auditEntryPoints(
  files: ReadonlyMap<string, string>,
  allowlist: EntryPointAllowlist
): string[] {
  const problems: string[] = [];
  const configs = Object.keys(allowlist).filter((file) => allowlist[file]?.role === 'config');
  const fixtures = new Set(
    Object.keys(allowlist).filter((file) => allowlist[file]?.role === 'isolating-fixture')
  );

  for (const file of Object.keys(allowlist)) {
    if (!files.has(file)) problems.push(`${file}: on the allowlist but missing`);
  }

  for (const [file, original] of files) {
    const role = allowlist[file];
    if (role?.role === 'samples' && file !== SAMPLES_FILE) {
      problems.push(`${file}: only ${SAMPLES_FILE} may hold sample code`);
    }
    // The sample file's strings are the bypasses it describes; scan the
    // code around them. Every other file is scanned whole.
    const source = role?.role === 'samples' && file === SAMPLES_FILE ? codeOnly(original) : original;

    if (SOURCE_FILE.test(file)) {
      const references = [...original.matchAll(PACKAGE_REFERENCE)].map(([, , name]) => name);
      if (references.length > 0 && !role) {
        problems.push(`${file}: references ${references.join(', ')} but is not on the allowlist`);
      }
      if (role?.role === 'helper') {
        const allowed = [...source.matchAll(NAMED_PLAYWRIGHT_IMPORT)].filter(
          ([, typeKeyword, clause = '']) =>
            typeKeyword !== undefined ||
            bindings(clause).every(({ imported, typeOnly }) => typeOnly || imported === 'expect')
        );
        if (allowed.length !== references.length) {
          problems.push(`${file}: a helper may import only types and expect from @playwright/test`);
        }
      }
    }

    if (PLAYWRIGHT_CONFIG_NAME.test(file) && role?.role !== 'config') {
      problems.push(`${file}: Playwright config name but not on the allowlist as a config`);
    }

    if (TEXT_FILE.test(file)) {
      for (const line of source.split('\n')) {
        const args = CLI_INVOCATION.exec(line)?.[1] ?? '';
        for (const [, config = ''] of args.matchAll(CLI_CONFIG_ARG)) {
          const known = configs.some((path) => path === config || path.endsWith(`/${config}`));
          if (!known) problems.push(`${file}: runs Playwright with unlisted config ${config}`);
        }
        if (BROWSER_CLI.test(line) && !file.endsWith('.md')) {
          problems.push(`${file}: runs a Playwright browser command outside the test runner`);
        }
      }
    }

    if (COMMAND_FILE.test(file) && OWN_CONTEXT.test(source)) {
      problems.push(`${file}: opens a browser, context or page in an inline command`);
    }

    // Every listed file but external suites is held to the fixtures,
    // whatever its role (runner, helper, config, the audit itself, the
    // code of the sample file); unlisted files under a config's testDir are
    // checked below.
    if (role && role.role !== 'external' && SOURCE_FILE.test(file)) {
      if (OWN_CONTEXT.test(source)) {
        problems.push(`${file}: opens its own browser, context or page outside the fixture`);
      }
    }
  }

  for (const [file, role] of Object.entries(allowlist)) {
    const source = files.get(file);
    if (source === undefined) continue;
    switch (role.role) {
      case 'isolating-fixture':
        if (!/\bisolateFromThirdPartyHosts\s*\(\s*context\b/.test(source)) {
          problems.push(`${file}: isolating fixture does not call isolateFromThirdPartyHosts`);
        }
        break;
      case 'external':
        if (!source.includes('RUN_EXTERNAL') || !/\btest\.skip\(/.test(source)) {
          problems.push(`${file}: external entry point is not opt-in via RUN_EXTERNAL`);
        }
        break;
      case 'runner':
        if (!(role.config in allowlist) || allowlist[role.config]?.role !== 'config') {
          problems.push(`${file}: runner config ${role.config} is not an allowlisted config`);
        }
        break;
      case 'config': {
        const declared = [...source.matchAll(TEST_DIR)].map(([, , dir = '']) => dir);
        const testDir = posix.normalize(posix.join(posix.dirname(file), role.testDir));
        if (
          declared.length === 0 ||
          declared.some((dir) => posix.normalize(dir) !== posix.normalize(role.testDir))
        ) {
          problems.push(`${file}: every testDir must be ${role.testDir}`);
        }
        if (!/\bisolatedLaunchOptions\s*\(/.test(source)) {
          problems.push(`${file}: does not launch with isolatedLaunchOptions`);
        }
        if (!/\benforceIsolatedLaunch\s*\(/.test(source)) {
          problems.push(`${file}: does not call enforceIsolatedLaunch`);
        }
        for (const module of role.fixtures) {
          const viaFixture =
            fixtures.has(module) ||
            testSources(module, files.get(module) ?? '', files).some((m) => fixtures.has(m));
          if (!viaFixture) problems.push(`${file}: ${module} is not an isolating fixture`);
        }
        const inDir = [...files.keys()].filter(
          (path) => testDir === '.' || path.startsWith(`${testDir}/`)
        );
        for (const spec of inDir.filter((path) => SPEC_FILE.test(path))) {
          if (allowlist[spec]?.role === 'external') continue;
          const sources = testSources(spec, files.get(spec) ?? '', files);
          if (sources.length === 0 || !sources.every((m) => role.fixtures.includes(m))) {
            problems.push(`${spec}: does not take test from an isolating fixture of ${file}`);
          }
        }
        for (const path of inDir.filter((p) => SOURCE_FILE.test(p) && !allowlist[p])) {
          if (OWN_CONTEXT.test(files.get(path) ?? '')) {
            problems.push(`${path}: opens its own browser, context or page outside the fixture`);
          }
        }
        break;
      }
      default:
        break;
    }
  }

  return problems;
}
