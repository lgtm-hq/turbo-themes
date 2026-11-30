import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASELINE_SPECS, expect, test } from './fixtures';
import {
  auditEntryPoints,
  type EntryPointAllowlist,
  SOURCE_FILE,
  TEXT_FILE,
} from './helpers/entry-points';
import { BYPASSES, SAMPLE_ALLOWLIST, SAMPLE_REPO } from './helpers/entry-point-samples';
import { BLOCKED_BY_FIXTURE, probeThirdPartyRequest } from './helpers/third-party-probe';

/**
 * Third-party isolation (#1478, #1509).
 *
 * CI runs browser tests under an egress block that does not always refuse
 * blocked requests quickly. When the Google Fonts hosts hang, page `load`
 * never fires and every test that navigates times out. The shared fixtures
 * abort every request that is not to the test server; these tests prove it
 * and keep every browser-automation entry point in the repository on those
 * fixtures or on the documented external list.
 *
 * Rule for specs in an isolated suite: use the `page` / `context` fixtures.
 * Do not open a browser, context or page yourself (`browser.newContext()`,
 * `browser.newPage()`, `launch()`), because only the fixture's context
 * carries the isolating route. The audit rejects those calls.
 */

const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

const e2eDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(e2eDir, '..');

/**
 * Specs that may use `@playwright/test` directly. Only the opt-in external
 * suite, which exists to reach third-party hosts.
 */
const EXTERNAL_SPECS = new Set(['stackblitz.spec.ts']);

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

  // This audit, which names the packages as data.
  'e2e/helpers/entry-points.ts': { role: 'guard' },
  'e2e/helpers/entry-point-samples.ts': { role: 'guard' },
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

  test.describe('the entry-point audit', () => {
    test('passes an isolated sample repository', () => {
      expect(auditEntryPoints(new Map(Object.entries(SAMPLE_REPO)), SAMPLE_ALLOWLIST)).toEqual([]);
    });

    for (const bypass of BYPASSES) {
      test(`flags ${bypass.name}`, () => {
        const files = new Map(Object.entries({ ...SAMPLE_REPO, ...bypass.files }));
        const problems = auditEntryPoints(files, { ...SAMPLE_ALLOWLIST, ...bypass.allow });

        for (const file of bypass.flags) {
          expect(problems.some((problem) => problem.startsWith(`${file}:`)), file).toBe(true);
        }
      });
    }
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
