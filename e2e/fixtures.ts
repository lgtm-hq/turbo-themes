import { type BrowserContext, type Page, test as base, expect } from '@playwright/test';
import { BasePage } from './pages/BasePage';
import { HomePage } from './pages/HomePage';
import { ThemeDropdown } from './pages/components/ThemeDropdown';

/**
 * Extended test fixtures with page objects.
 * Provides easy access to page objects and ensures proper cleanup.
 */
export type TestFixtures = {
  homePage: HomePage;
  basePage: BasePage;
  themeDropdown: ThemeDropdown;
};

/**
 * Helper function to clean up localStorage after tests.
 * Swallows errors to avoid masking test failures.
 *
 * @param page - The Playwright page instance to clean up.
 */
async function cleanupLocalStorage(page: Page): Promise<void> {
  try {
    if (!page.isClosed()) {
      await page.evaluate(() => localStorage.clear());
    }
  } catch {
    // Swallow cleanup errors to avoid masking test failures
    // Page may be closed or navigated away, which is fine
  }
}

/**
 * Whether a test keeps live third-party requests.
 *
 * macOS visual baselines were captured locally with the web fonts loaded
 * (#839), so tests that compare against a baseline screenshot keep the
 * network off Linux to keep matching them. Linux baselines were captured
 * with third-party hosts blocked (harden-runner egress policy), so
 * isolation does not change them.
 *
 * The exception is by spec file, not by the `@visual` tag alone: some
 * `@visual` tests take no screenshot and must stay isolated everywhere.
 *
 * @param tags - The running test's tags.
 * @param file - Path of the running spec file.
 * @returns True when isolation is skipped for this test.
 */
export function keepsThirdPartyNetwork(tags: readonly string[], file: string): boolean {
  return (
    process.platform !== 'linux' &&
    tags.includes('@visual') &&
    BASELINE_SPECS.has(file.split(/[\\/]/).pop() ?? '')
  );
}

/** Spec files whose tests compare against baseline screenshots. */
export const BASELINE_SPECS: ReadonlySet<string> = new Set([
  'visual-regression.spec.ts',
  'playground-visual.spec.ts',
]);

/**
 * Makes a browser context independent of third-party hosts.
 *
 * Aborts every request whose origin is not the test server, so no test
 * waits on a host that CI blocks but does not refuse (#1478), and records
 * any third-party response that still arrives (a page-level route that
 * calls `route.continue()` bypasses this handler) so the caller can fail
 * the test.
 *
 * @param context - The browser context to isolate.
 * @param allowedOrigin - Origin of the test server.
 * @returns Third-party URLs that reached the network.
 */
export async function isolateFromThirdPartyHosts(
  context: BrowserContext,
  allowedOrigin: string
): Promise<string[]> {
  const leaked: string[] = [];
  await context.route(
    (url) => url.origin !== allowedOrigin,
    (route) => route.abort('blockedbyclient')
  );
  context.on('response', (response) => {
    const url = new URL(response.url());
    if (url.protocol.startsWith('http') && url.origin !== allowedOrigin) {
      leaked.push(response.url());
    }
  });
  return leaked;
}

export const test = base.extend<TestFixtures>({
  context: async ({ context, baseURL }, use, testInfo) => {
    if (!baseURL) {
      // Without a test-server origin nothing can be told apart from a
      // third party, so fail rather than run unisolated.
      throw new Error('baseURL is not set; cannot isolate the test from third-party hosts');
    }
    if (keepsThirdPartyNetwork(testInfo.tags, testInfo.file)) {
      await use(context);
      return;
    }
    const leaked = await isolateFromThirdPartyHosts(context, new URL(baseURL).origin);
    await use(context);
    expect(leaked, 'requests to third-party hosts reached the network').toEqual([]);
  },

  homePage: async ({ page }, use) => {
    const homePage = new HomePage(page);
    await use(homePage);
    await cleanupLocalStorage(page);
  },

  basePage: async ({ page }, use) => {
    const basePage = new BasePage(page);
    await use(basePage);
    await cleanupLocalStorage(page);
  },

  themeDropdown: async ({ page }, use) => {
    const themeDropdown = new ThemeDropdown(page);
    await use(themeDropdown);
    await cleanupLocalStorage(page);
  },
});

export { expect };
