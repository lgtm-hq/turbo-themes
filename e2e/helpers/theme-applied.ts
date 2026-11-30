/**
 * Fail-closed wait for a theme to be painted (#1078).
 *
 * See `theme-paint.ts` for what "painted" means. This wait throws when the
 * theme is not painted within the timeout; it never resolves on a timeout.
 */

import { expect, type Page } from '@playwright/test';

import { inspectThemeApplication } from './theme-paint';

export { inspectThemeApplication, type ThemeApplicationStatus } from './theme-paint';

/**
 * Waits until the theme is painted and throws if it is not.
 *
 * @param page - Playwright page
 * @param themeId - Theme id to wait for; omit to only require theme tokens
 * @param timeoutMs - Maximum time to wait (default 5000)
 * @throws Error naming the theme, the timeout and the checks still failing
 */
export async function waitForThemeApplied(page: Page, themeId?: string, timeoutMs = 5000): Promise<void> {
  try {
    await expect
      .poll(async () => (await page.evaluate(inspectThemeApplication, themeId)).ok, { timeout: timeoutMs })
      .toBe(true);
  } catch (error: unknown) {
    let detail = '';
    try {
      const status = await page.evaluate(inspectThemeApplication, themeId);
      if (status.missing.length > 0) {
        detail = ` Still missing: ${status.missing.join('; ')}.`;
      }
    } catch {
      // The page may be closed; the timeout message still stands.
    }
    const subject = themeId ? `Theme "${themeId}"` : 'Theme tokens';
    throw new Error(`${subject} was not applied within ${timeoutMs}ms.${detail}`, { cause: error });
  }
}
