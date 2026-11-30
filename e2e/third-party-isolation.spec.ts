import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASELINE_SPECS, expect, test } from './fixtures';

/**
 * Third-party isolation (#1478).
 *
 * CI runs browser tests under an egress block that does not always refuse
 * blocked requests quickly. When the Google Fonts hosts hang, page `load`
 * never fires and every test that navigates times out. The shared fixture
 * aborts every request that is not to the test server; these tests prove
 * it and keep every spec on that fixture.
 */

const FONT_HOSTS = ['fonts.googleapis.com', 'fonts.gstatic.com'];

const e2eDir = dirname(fileURLToPath(import.meta.url));

/**
 * Specs that may use `@playwright/test` directly. Only the opt-in external
 * suite, which exists to reach third-party hosts.
 */
const EXTERNAL_SPECS = new Set(['stackblitz.spec.ts']);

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

const repoRoot = join(e2eDir, '..');

/**
 * Playwright configs and the fixture module that isolates their tests.
 * A new config must be added here with an isolating fixture (#1509).
 */
const ISOLATED_CONFIGS: Readonly<Record<string, string>> = {
  'playwright.config.ts': 'e2e/fixtures.ts',
  'examples/playwright.config.ts': 'examples/test-utils/fixtures.ts',
};

/**
 * Playwright entry points that exist to reach third-party hosts, with the
 * reason. They must be opt-in so the default runs stay isolated.
 */
const EXTERNAL_ENTRY_POINTS: Readonly<Record<string, string>> = {
  'e2e/stackblitz.spec.ts': 'loads StackBlitz templates; skipped unless RUN_EXTERNAL=1',
};

/** Directories that hold dependencies, build output or reports, not sources. */
const SKIPPED_DIRS = new Set([
  '.astro',
  '.build',
  '.bundle',
  '.git',
  '.venv',
  '_site',
  'build',
  'coverage',
  'dist',
  'lighthouse-reports',
  'node_modules',
  'playwright-report',
  'snapshots',
  'test-results',
  'vendor',
]);

const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]s|tsx|jsx)$/;

/** A module that imports Playwright's `test` (or the whole module). */
const IMPORTS_PLAYWRIGHT_TEST =
  /import\s*(?:\{[^}]*\btest\b[^}]*\}|\*\s*as\s+\w+|\w+)\s*from\s*['"]@playwright\/test['"]|require\(\s*['"]@playwright\/test['"]\s*\)/;

/** Code that starts a browser outside the Playwright test runner. */
const LAUNCHES_BROWSER =
  /\b(?:chromium|firefox|webkit)\s*\.\s*(?:launch|launchPersistentContext|launchServer|connect)\s*\(|(?:from\s*|require\(\s*)['"](?:playwright|playwright-core|puppeteer|puppeteer-core)['"]/;

const PLAYWRIGHT_CONFIG = /(?:^|\/)playwright(?:\.[\w-]+)?\.config\.[cm]?[jt]s$/;

/**
 * Lists every source file in the repository, outside dependencies and
 * build output.
 *
 * @param dir - Directory to scan.
 * @returns Paths relative to the repository root, with forward slashes.
 */
function listSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : listSources(path);
    return SOURCE_EXTENSIONS.test(entry.name) ? [relative(repoRoot, path).split(sep).join('/')] : [];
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

  test.describe('every Playwright entry point is isolated or documented as external', () => {
    // Read once: the scan walks the whole repository.
    const sources = listSources(repoRoot);
    const read = (file: string): string => readFileSync(join(repoRoot, file), 'utf8');
    const isolatingFixtures = new Set(Object.values(ISOLATED_CONFIGS));

    test('every Playwright config has an isolating fixture', () => {
      const configs = sources.filter((file) => PLAYWRIGHT_CONFIG.test(file));

      expect(configs.toSorted()).toEqual(Object.keys(ISOLATED_CONFIGS).toSorted());
    });

    test('every isolating fixture isolates its browser context', () => {
      for (const fixture of isolatingFixtures) {
        expect(read(fixture), fixture).toMatch(/\bisolateFromThirdPartyHosts\(\s*context\b/);
      }
    });

    test('only isolating fixtures and external suites import Playwright test', () => {
      const unisolated = sources.filter(
        (file) =>
          !isolatingFixtures.has(file) &&
          !(file in EXTERNAL_ENTRY_POINTS) &&
          IMPORTS_PLAYWRIGHT_TEST.test(read(file))
      );

      expect(unisolated, 'modules importing test from @playwright/test bypass isolation').toEqual(
        []
      );
    });

    test('nothing launches a browser outside the test runner', () => {
      const launchers = sources.filter(
        (file) => !(file in EXTERNAL_ENTRY_POINTS) && LAUNCHES_BROWSER.test(read(file))
      );

      expect(launchers, 'browsers launched here skip the isolating fixtures').toEqual([]);
    });

    test('every external entry point is opt-in and still present', () => {
      for (const file of Object.keys(EXTERNAL_ENTRY_POINTS)) {
        expect(read(file), file).toContain('RUN_EXTERNAL');
      }
    });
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
