import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import examplesConfig from '../examples/playwright.config';
import siteConfig from '../playwright.config';
import { expect, test } from './fixtures';
import { failures, listProjects, runAddedProject } from './helpers/added-project-run';
import { browserIsIsolated } from './helpers/browser-isolation-check';
import {
  auditEntryPoints,
  type EntryPointAllowlist,
  SOURCE_FILE,
  TEXT_FILE,
} from './helpers/entry-points';
import {
  RUNTIME_BYPASS_GROUPS,
  RUNTIME_PROBE,
  runtimeBypassTests,
} from './helpers/entry-point-samples';
import { isIsolatingLaunch } from './helpers/isolated-browser';
import {
  BASELINE_PROJECT,
  BASELINE_SPECS,
  BASELINES_KEEP_NETWORK,
  EXTERNAL_PROJECT,
  EXTERNAL_SPECS,
  RUN_EXTERNAL,
} from './helpers/unisolated-projects';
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
const ISOLATED_CONFIGS = {
  'playwright.config.ts': siteConfig,
  'examples/playwright.config.ts': examplesConfig,
};

/** Playwright CLI script, for the added-project runs. */
const PLAYWRIGHT_CLI = createRequire(join(repoRoot, 'package.json')).resolve(
  '@playwright/test/cli'
);

/**
 * Projects allowed to launch unisolated, with the condition under which
 * each may exist. Only the site config has any.
 */
const UNISOLATED_PROJECTS: Readonly<Record<string, boolean>> = {
  [BASELINE_PROJECT]: BASELINES_KEEP_NETWORK,
  [EXTERNAL_PROJECT]: RUN_EXTERNAL,
};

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

  test('the worker check reads an isolated command line from the real browser', async ({
    browser,
  }) => {
    expect(await browserIsIsolated(browser)).toBe(true);
  });

  test.describe('projects added to an isolated config', () => {
    // One after the other: each run starts its own browsers.
    test.describe.configure({ mode: 'default' });

    for (const config of Object.keys(ISOLATED_CONFIGS)) {
      for (const group of Object.keys(RUNTIME_BYPASS_GROUPS)) {
        test(`${group}: isolated however a spec reaches out (${config})`, async () => {
          const report = await runAddedProject({
            repoRoot,
            config,
            cli: PLAYWRIGHT_CLI,
            specs: { 'probe.ts': RUNTIME_PROBE, ...RUNTIME_BYPASS_GROUPS[group] },
          });

          expect(report.errors ?? [], 'run errors').toEqual([]);
          expect(failures(report.suites), 'specs that reached out or were not refused').toEqual(
            []
          );
          expect(report.stats?.expected).toBe(runtimeBypassTests(group));
        });
      }
    }
  });

  test('the external project exists only for RUN_EXTERNAL=1', async () => {
    const projects = async (value: string): Promise<string[]> =>
      listProjects(repoRoot, 'playwright.config.ts', PLAYWRIGHT_CLI, { RUN_EXTERNAL: value });

    expect(await projects('0')).not.toContain(EXTERNAL_PROJECT);
    expect(await projects('true')).not.toContain(EXTERNAL_PROJECT);
    expect(await projects('1')).toContain(EXTERNAL_PROJECT);
  });

  test('every project of an isolated config launches isolated Chromium', () => {
    for (const [file, config] of Object.entries(ISOLATED_CONFIGS)) {
      // A project added later inherits this.
      expect(isIsolatingLaunch(config.use?.launchOptions), `${file} use.launchOptions`).toBe(true);
      for (const project of config.projects ?? []) {
        const use = { ...config.use, ...project.use };
        const where = `${file} project ${project.name}`;
        expect(use.defaultBrowserType ?? use.browserName ?? 'chromium', where).toBe('chromium');
        if (isIsolatingLaunch(use.launchOptions)) continue;
        // An unisolated project is one of the documented exceptions, in
        // the site config, and exists only under its condition.
        expect(file, where).toBe('playwright.config.ts');
        expect(UNISOLATED_PROJECTS[project.name ?? ''], where).toBe(true);
      }
    }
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
