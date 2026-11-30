import { type Page, test as base, expect } from '@playwright/test';
import {
  type IsolationCheckFixtures,
  type IsolationCheckWorkerFixtures,
  isolateFromThirdPartyHosts,
  isolationChecks,
} from '../../e2e/fixtures';
import { themeIds } from '../../packages/core/src/tokens/index.js';

/**
 * Valid theme IDs used across all examples.
 * Imported from core package (single source of truth).
 */
export const VALID_THEMES = themeIds;

export type ThemeId = (typeof themeIds)[number];

/**
 * Extended test fixtures for example tests.
 */
export type ExampleTestFixtures = {
  examplePage: Page;
};

/**
 * Helper function to clean up localStorage after tests.
 */
async function cleanupLocalStorage(page: Page): Promise<void> {
  try {
    if (!page.isClosed()) {
      await page.evaluate(() => localStorage.clear());
    }
  } catch {
    // Swallow cleanup errors to avoid masking test failures
  }
}

/**
 * Extended test with example fixtures.
 *
 * The config launches Chromium so it resolves no host but the test server
 * (#1516), and the shared isolation checks fail a test whose browser is
 * not isolated. As a
 * second line, the browser context is isolated from third-party hosts with
 * the same helper as the site's E2E suites (#1478, #1509): every request that is not
 * to the test server is aborted, so no example test waits on a host that CI
 * blocks but does not refuse, and a third-party response that still
 * arrives fails the test.
 */
export const test = base.extend<
  ExampleTestFixtures & IsolationCheckFixtures,
  IsolationCheckWorkerFixtures
>({
  ...isolationChecks,

  context: async ({ context, baseURL }, use) => {
    if (!baseURL) {
      // Without a test-server origin nothing can be told apart from a
      // third party, so fail rather than run unisolated.
      throw new Error('baseURL is not set; cannot isolate the test from third-party hosts');
    }
    const leaked = await isolateFromThirdPartyHosts(context, new URL(baseURL).origin);
    await use(context);
    expect(leaked, 'requests to third-party hosts reached the network').toEqual([]);
  },

  examplePage: async ({ page }, use) => {
    await use(page);
    await cleanupLocalStorage(page);
  },
});

export { expect };
