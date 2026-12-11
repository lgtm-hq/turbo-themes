import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from './fixtures';
import {
  CHILD_RUN_TEST_TIMEOUT_MS,
  type ChildReport,
  failures,
  listProjects,
  runAddedProject,
  runSiteCopy,
} from './helpers/added-project-run';
import { browserIsIsolated } from './helpers/browser-isolation-check';
import {
  auditEntryPoints,
  type EntryPointAllowlist,
  SOURCE_FILE,
  TEXT_FILE,
} from './helpers/entry-points';
import { NETWORK_OPTIONS, SAFE_OPTIONS } from './helpers/option-classes';
import { OPTIONS_DECLARATIONS, optionKeys } from './helpers/option-keys';
import {
  RUNTIME_BYPASS_GROUPS,
  RUNTIME_PROBE,
  runtimeBypassTests,
  SHUTDOWN_HANG_SPECS,
  SLOW_CLEAN_SPECS,
  SLOW_THEN_EXIT_HANG_SPECS,
} from './helpers/runtime-bypass-samples';
import { BASELINE_SPECS, EXTERNAL_PROJECT, EXTERNAL_SPECS } from './helpers/unisolated-projects';
import { BLOCKED_BY_FIXTURE, probeThirdPartyRequest } from './helpers/third-party-probe';

/**
 * Third-party isolation (#1478, #1509, #1516).
 *
 * CI runs browser tests under an egress block that does not always refuse
 * blocked requests quickly. When the Google Fonts hosts hang, page `load`
 * never fires and every test that navigates times out. The Playwright
 * configs launch Chromium so it resolves no host but the test server, and
 * the shared fixtures also abort every request that is not to the test
 * server. These tests prove both, and keep every browser-automation entry
 * point in the repository on those configs and fixtures or on the
 * documented external list.
 *
 * Rule for specs in an isolated suite: use the `page` / `context` fixtures
 * and do not open a browser, context or page yourself. The browser-level
 * block still holds if you do, but the audit rejects those calls.
 *
 * The audit's own sample tests are in `entry-point-audit.spec.ts`, and the
 * isolation rules' unit tests in `isolation-rules.spec.ts`.
 */

const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

const e2eDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(e2eDir, '..');

/**
 * Every file that names a browser-automation package, with its role
 * (see `helpers/entry-points.ts`). A file that names one of those packages
 * and is not listed here fails the audit; so does a listed file that no
 * longer exists.
 */
const ENTRY_POINTS: EntryPointAllowlist = {
  // Isolating fixtures.
  'e2e/fixtures.ts': { role: 'isolating-fixture' },
  'examples/test-utils/fixtures.ts': { role: 'isolating-fixture' },

  // Configs and the fixtures their specs must use.
  'playwright.config.ts': { role: 'config', testDir: './e2e', fixtures: ['e2e/fixtures.ts'] },
  'examples/playwright.config.ts': {
    role: 'config',
    testDir: '.',
    fixtures: ['examples/test-utils/fixtures.ts', 'examples/test-utils/index.ts'],
  },

  // Runners.
  'scripts/test-examples.mjs': { role: 'runner', config: 'examples/playwright.config.ts' },

  // Documented external suites.
  'e2e/stackblitz.spec.ts': {
    role: 'external',
    reason: 'loads StackBlitz templates; skipped unless RUN_EXTERNAL=1',
  },

  // This audit, which names the packages as data, and its sample code.
  'e2e/helpers/entry-points.ts': { role: 'guard' },
  'e2e/helpers/entry-point-samples.ts': { role: 'samples' },
  'e2e/helpers/runtime-bypass-samples.ts': { role: 'samples' },
  'e2e/third-party-isolation.spec.ts': { role: 'guard' },

  // Helpers: types and `expect` only.
  'e2e/accessibility.spec.ts': { role: 'helper' },
  'e2e/fixtures/theme-helpers.ts': { role: 'helper' },
  'e2e/helpers.ts': { role: 'helper' },
  'e2e/helpers/font-host-blackhole.ts': { role: 'helper' },
  'e2e/helpers/navigation-utils.ts': { role: 'helper' },
  'e2e/helpers/network-utils.ts': { role: 'helper' },
  'e2e/helpers/screenshot-utils.ts': { role: 'helper' },
  'e2e/helpers/theme-applied.ts': { role: 'helper' },
  'e2e/helpers/third-party-probe.ts': { role: 'helper' },
  'e2e/pages/BasePage.ts': { role: 'helper' },
  'e2e/pages/HomePage.ts': { role: 'helper' },
  'e2e/pages/components/ThemeDropdown.ts': { role: 'helper' },
  'e2e/reports-links.spec.ts': { role: 'helper' },
  'e2e/theme-readiness.spec.ts': { role: 'helper' },
  'examples/bootstrap/test/pages/BootstrapExamplePage.ts': { role: 'helper' },
  'examples/html-vanilla/test/pages/HtmlVanillaPage.ts': { role: 'helper' },
  'examples/jekyll/test/pages/JekyllExamplePage.ts': { role: 'helper' },
  'examples/react/test/pages/ReactExamplePage.ts': { role: 'helper' },
  'examples/tailwind/test/pages/TailwindExamplePage.ts': { role: 'helper' },
  'examples/test-utils/BaseExamplePage.ts': { role: 'helper' },
  'examples/test-utils/createExampleTestSuite.ts': { role: 'helper' },
  'examples/test-utils/helpers.ts': { role: 'helper' },
  'examples/vue/test/pages/VueExamplePage.ts': { role: 'helper' },
};

/**
 * Reads every tracked or new (not ignored) text file in the repository.
 * Uses git's file list instead of walking and skipping directories by name,
 * so a source directory called `build` or `vendor` is still scanned.
 *
 * @returns Repository-relative paths and contents.
 */
function readRepository(): Map<string, string> {
  const listed = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  )
    .split('\0')
    .filter((file) => file !== '' && (SOURCE_FILE.test(file) || TEXT_FILE.test(file)));
  return new Map(
    listed
      .filter((file) => existsSync(join(repoRoot, file)))
      .map((file) => [file, readFileSync(join(repoRoot, file), 'utf8')])
  );
}

/** The isolated configs, by repository-relative path. */
const ISOLATED_CONFIGS = ['playwright.config.ts', 'examples/playwright.config.ts'];

/** Playwright CLI script, for the added-project runs. */
const PLAYWRIGHT_CLI = createRequire(join(repoRoot, 'package.json')).resolve(
  '@playwright/test/cli'
);

/**
 * Playwright's type definitions at the installed version, found through
 * the packages the repository depends on.
 */
const PLAYWRIGHT_TYPES = ((): string => {
  const fromRepo = createRequire(join(repoRoot, 'package.json'));
  const fromTest = createRequire(fromRepo.resolve('@playwright/test/package.json'));
  const fromPlaywright = createRequire(fromTest.resolve('playwright/package.json'));
  return join(dirname(fromPlaywright.resolve('playwright-core/package.json')), 'types', 'types.d.ts');
})();

/**
 * Records a child run's timing on the running test.
 *
 * @param report - The child run's report.
 */
function annotate(report: ChildReport): void {
  const { timing } = report;
  if (timing === undefined) return;
  test.info().annotations.push({
    type: 'child run',
    description: `tests finished ${timing.finishedMs ?? '?'} ms, process exited ${timing.exitedMs} ms`,
  });
}

/**
 * Runs specs in projects added to the site config, with the test timeout a
 * child run needs.
 *
 * @param specs - Specs by path under `test/`.
 * @returns The child run's report.
 */
async function runSpecs(specs: Readonly<Record<string, string>>): Promise<ChildReport> {
  test.setTimeout(CHILD_RUN_TEST_TIMEOUT_MS);
  const report = await runAddedProject({ repoRoot, cli: PLAYWRIGHT_CLI, specs }, 'playwright.config.ts');
  annotate(report);
  return report;
}

/**
 * One child run of a runtime group: in projects added to an isolated
 * config, or in a copy of the site config.
 *
 * @param group - Group name in `RUNTIME_BYPASS_GROUPS`.
 * @param config - Config, for added-project groups.
 * @returns The child run's report.
 */
async function runGroup(group: string, config: string): Promise<ChildReport> {
  const { run, projects = [], specs } = RUNTIME_BYPASS_GROUPS[group] ?? { run: 'added-projects', specs: {} };
  const cli = PLAYWRIGHT_CLI;
  return run === 'site-copy'
    ? runSiteCopy({ repoRoot, cli, specs: { 'e2e/probe.ts': RUNTIME_PROBE, ...specs } }, projects)
    : runAddedProject({ repoRoot, cli, specs: { 'probe.ts': RUNTIME_PROBE, ...specs } }, config);
}

/** Every child run: each added-project group per config, each site-copy group once. */
const CHILD_RUNS = Object.entries(RUNTIME_BYPASS_GROUPS).flatMap(([group, { run }]) =>
  run === 'site-copy'
    ? [{ group, config: 'playwright.config.ts (copy)' }]
    : ISOLATED_CONFIGS.map((config) => ({ group, config }))
);

/**
 * Lists every spec file under the E2E directory.
 *
 * @param dir - Directory to scan.
 * @returns Spec paths relative to the E2E directory.
 */
function listSpecs(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'snapshots' ? [] : listSpecs(path);
    return entry.name.endsWith('.spec.ts') ? [relative(e2eDir, path)] : [];
  });
}

test.describe('Third-party isolation @smoke @a11y', () => {
  test('home page never reaches a third-party host', async ({ page, baseURL }) => {
    const attempted: string[] = [];
    const reached: string[] = [];
    const origin = new URL(baseURL ?? '').origin;
    page.on('request', (request) => {
      if (new URL(request.url()).origin !== origin) attempted.push(request.url());
    });
    page.on('response', (response) => {
      if (new URL(response.url()).origin !== origin) reached.push(response.url());
    });

    await page.goto('/');

    // The page does ask for the web fonts, so the check is not vacuous.
    expect(attempted.some((url) => FONT_HOSTS.includes(new URL(url).hostname))).toBe(true);
    expect(reached).toEqual([]);
  });

  test('the fixture itself aborts third-party requests', async ({ page }) => {
    await page.goto('/');

    expect(await probeThirdPartyRequest(page)).toMatch(BLOCKED_BY_FIXTURE);
  });

  test('the browser resolves no third-party host without the fixture route', async ({
    context,
    page,
  }) => {
    await page.goto('/');
    await context.unrouteAll();

    const started = Date.now();
    expect(await probeThirdPartyRequest(page)).toMatch(/^net::ERR_NAME_NOT_RESOLVED\b/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('the browser check finds this browser launched isolated', async ({
    browser,
  }) => {
    expect(await browserIsIsolated(browser)).toBe(true);
  });

  test.describe('runtime bypass groups', () => {
    // One after the other: each run starts its own browsers.
    test.describe.configure({ mode: 'default' });

    for (const { group, config } of CHILD_RUNS) {
      test(`${group}: isolated however a spec reaches out (${config})`, async () => {
        test.setTimeout(CHILD_RUN_TEST_TIMEOUT_MS);
        const report = await runGroup(group, config);

        expect(report.errors ?? [], 'run errors').toEqual([]);
        expect(failures(report.suites), 'specs that reached out or were not refused').toEqual([]);
        annotate(report);
        expect(report.stats?.expected).toBe(runtimeBypassTests(group));
      });
    }
  });

  test.describe('child-run budgets', () => {
    test('a child run that hangs at shutdown fails although its test passed', async () => {
      const report = await runSpecs(SHUTDOWN_HANG_SPECS);

      expect(report.stats?.expected).toBe(1);
      expect(report.errors?.map(({ message }) => message).join('\n')).toMatch(
        /did not exit by itself within .* \(a hang at shutdown/
      );
    });

    test('a hang at shutdown after slow tests fails with both times', async () => {
      const report = await runSpecs(SLOW_THEN_EXIT_HANG_SPECS);

      expect(report.stats?.expected).toBe(1);
      expect(report.errors?.map(({ message }) => message).join('\n')).toMatch(
        /a hang at shutdown; tests finished at \d+\.\d s, process stopped at \d+\.\d s/
      );
    });

    test('slow tests that finish within the budget and exit at once pass', async () => {
      const report = await runSpecs(SLOW_CLEAN_SPECS);

      expect(report.errors ?? []).toEqual([]);
      expect(report.stats?.expected).toBe(1);
    });
  });

  test('every option Playwright accepts for the guarded calls is classified', () => {
    const types = readFileSync(PLAYWRIGHT_TYPES, 'utf8');
    const keys = Object.entries(OPTIONS_DECLARATIONS).map(([call, declaration]) => ({
      call,
      names: optionKeys(types, declaration),
    }));
    const unclassified = keys.flatMap(({ call, names }) =>
      names.filter((name) => !SAFE_OPTIONS.has(name) && !(name in NETWORK_OPTIONS)).map((name) => `${call}.${name}`)
    );

    // Each declaration read is the right one: it has the options of its contract.
    for (const { call, names } of keys) {
      expect(names, call).toEqual(expect.arrayContaining([...(OPTIONS_DECLARATIONS[call]?.contract ?? [])]));
    }
    expect(unclassified, 'classify these in e2e/helpers/option-classes.ts').toEqual([]);
  });

  test('composed or renamed option types are read right or fail clearly', () => {
    const types = readFileSync(PLAYWRIGHT_TYPES, 'utf8');
    const server = OPTIONS_DECLARATIONS.launchServer ?? { interface: 'BrowserType', contract: [] };
    const page = OPTIONS_DECLARATIONS.newPage ?? { interface: 'Browser', contract: [] };
    const context = OPTIONS_DECLARATIONS.newContext ?? { interface: 'BrowserContextOptions', contract: [] };
    // Replaces a method's inline options with another form; the original
    // inline type stays behind as a later declaration the parser must not read.
    // The method is looked up inside its own interface, because another
    // interface can declare a method of the same name first (Playwright 1.66
    // gave BrowserContext an options type for its page method, ahead of
    // the one on Browser).
    const recompose = (declaration: { interface: string; method?: string }, form: string): string => {
      const { interface: owner, method } = declaration;
      const needle = `${method}(options?: {`;
      const at = types.indexOf(needle, types.indexOf(`export interface ${owner} {`));
      if (method === undefined || at === -1) throw new Error(`cannot recompose ${owner}.${method}`);
      return (
        types.slice(0, at) +
        `${method}(options?: ${form}): Promise<void>;\n  later(options?: {` +
        types.slice(at + needle.length)
      );
    };

    expect(() => optionKeys(recompose(server, "Pick<LaunchOptions, 'headless'>"), server)).toThrow(
      /options type not understood: BrowserType.launchServer/
    );
    expect(() => optionKeys(recompose(page, 'BrowserContextOptions & { madeUp?: boolean }'), page)).toThrow(
      /options type not understood: Browser.newPage/
    );
    expect(optionKeys(recompose(server, 'LaunchOptions'), server)).toEqual(
      optionKeys(types, OPTIONS_DECLARATIONS.launch ?? { interface: 'LaunchOptions', contract: [] })
    );
    const renamed = types.replace('export interface BrowserContextOptions {', 'export interface ContextOptions {');
    expect(() => optionKeys(renamed, context)).toThrow(
      /options declaration not found: interface BrowserContextOptions/
    );
  });

  test('the external project exists only for RUN_EXTERNAL=1', async () => {
    const projects = async (value: string): Promise<string[]> =>
      listProjects(repoRoot, 'playwright.config.ts', PLAYWRIGHT_CLI, { RUN_EXTERNAL: value });

    expect(await projects('0')).not.toContain(EXTERNAL_PROJECT);
    expect(await projects('true')).not.toContain(EXTERNAL_PROJECT);
    expect(await projects('1')).toContain(EXTERNAL_PROJECT);
  });

  test('every spec uses the isolating fixture', () => {
    const direct = listSpecs(e2eDir).filter(
      (spec) =>
        !EXTERNAL_SPECS.has(spec) &&
        /import\s*\{[^}]*\btest\b[^}]*\}\s*from\s*'@playwright\/test'/.test(
          readFileSync(join(e2eDir, spec), 'utf8')
        )
    );

    expect(direct, 'specs importing test from @playwright/test bypass the fixture').toEqual([]);
  });

  test('every browser-automation entry point is isolated or documented as external', () => {
    expect(auditEntryPoints(readRepository(), ENTRY_POINTS)).toEqual([]);
  });

  test('the macOS network exception lists exactly the baseline-screenshot specs', () => {
    // This file names the matcher too, so leave it out of its own scan.
    const self = 'third-party-isolation.spec.ts';
    const withScreenshots = listSpecs(e2eDir).filter(
      (spec) =>
        spec !== self && readFileSync(join(e2eDir, spec), 'utf8').includes('toHaveScreenshot(')
    );

    expect(withScreenshots.toSorted()).toEqual([...BASELINE_SPECS].toSorted());
  });
});
