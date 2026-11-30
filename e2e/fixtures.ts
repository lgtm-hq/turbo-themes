import {
  type BrowserContext,
  type Fixtures,
  type Page,
  type PlaywrightTestArgs,
  type PlaywrightTestOptions,
  type PlaywrightWorkerArgs,
  type PlaywrightWorkerOptions,
  test as base,
  expect,
} from '@playwright/test';
import { assertTestIsolation } from './helpers/browser-isolation-check';
import { claimIdentityRecorder, exceptionOf } from './helpers/unisolated-projects';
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
 * Makes a browser context independent of third-party hosts.
 *
 * The second line of isolation: the Playwright configs already launch
 * Chromium so it resolves no host but the test server (#1516). This
 * aborts every request whose origin is not the test server, so no test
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

/**
 * Records who is running (#1516). Claimed here, when the fixtures load and
 * before any spec code runs, so nothing else can record an identity.
 */
const recordIdentity = claimIdentityRecorder();

/** Automatic fixtures that snapshot identities and check every test's browser. */
export type IsolationCheckFixtures = { _identityTest: void; _isolatedTest: void };
export type IsolationCheckWorkerFixtures = { _identityWorker: void };

/**
 * Isolation checks (#1516) for every test of every project that uses these
 * fixtures, whether or not the test asks for a page. Playwright sets up
 * automatic worker fixtures before any hook, and automatic test fixtures
 * (in the order they are registered) before the browser launch and the
 * test body, so the identity snapshots are taken before spec code can
 * change `test.info()`. Shared with the examples fixture.
 */
export const isolationChecks: Fixtures<
  IsolationCheckFixtures,
  IsolationCheckWorkerFixtures,
  PlaywrightTestArgs & PlaywrightTestOptions,
  PlaywrightWorkerArgs & PlaywrightWorkerOptions
> = {
  _identityWorker: [
    // Playwright requires a destructuring pattern; `browserName` is unused.
    async ({ browserName: _browserName }, use, workerInfo) => {
      recordIdentity.worker(workerInfo);
      await use();
    },
    { scope: 'worker', auto: true, box: true },
  ],
  _identityTest: [
    async ({ browserName: _browserName }, use, testInfo) => {
      recordIdentity.test(testInfo);
      await use();
    },
    { auto: true, box: true },
  ],
  // Unisolated exactly when the test has an approved exception.
  _isolatedTest: [
    async ({ _identityTest: _recorded, browser }, use, testInfo) => {
      await assertTestIsolation(browser, testInfo);
      await use();
    },
    { auto: true, box: true },
  ],
};

export const test = base.extend<
  TestFixtures & IsolationCheckFixtures,
  IsolationCheckWorkerFixtures
>({
  ...isolationChecks,

  context: async ({ context, baseURL, _identityTest: _recorded }, use, testInfo) => {
    if (!baseURL) {
      // Without a test-server origin nothing can be told apart from a
      // third party, so fail rather than run unisolated.
      throw new Error('baseURL is not set; cannot isolate the test from third-party hosts');
    }
    if (exceptionOf(testInfo) !== undefined) {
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
