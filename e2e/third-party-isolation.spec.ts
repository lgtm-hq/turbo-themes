import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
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
