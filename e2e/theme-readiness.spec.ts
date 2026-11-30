import type { Page, Route } from '@playwright/test';

import { expect, test } from './fixtures';
import { waitForThemeApplied } from './helpers';

/**
 * `waitForThemeApplied` must fail closed (#1078).
 *
 * Each test drives the page into a state where the theme is only half
 * applied and expects the readiness wait to throw. A helper that resolves
 * here lets axe and screenshots run against the wrong colors.
 *
 * The page boots on catppuccin-mocha, and `turbo-core.css` sets the same
 * mocha values on `:root`, so a page whose target sheet never applied still
 * shows mocha tokens.
 */

const TARGET = 'bulma-light';
const SHORT_TIMEOUT_MS = 1500;

/**
 * Opens the header theme menu and clicks a theme option without waiting
 * for the theme to apply.
 *
 * @param page - Playwright page
 * @param themeId - Theme option to click
 */
async function clickThemeOption(page: Page, themeId: string): Promise<void> {
  await page.locator('#theme-trigger').click();
  await expect(page.locator('#theme-menu')).toBeVisible();
  await page.locator(`.theme-option[data-theme="${themeId}"]`).click();
}

test.describe('Theme readiness fails closed', () => {
  test('throws while the target stylesheet is still loading', async ({ page }) => {
    const held: Route[] = [];
    await page.route(`**/themes/turbo/${TARGET}.css`, (route) => {
      held.push(route);
    });
    await page.goto('/');
    await waitForThemeApplied(page, 'catppuccin-mocha');

    await clickThemeOption(page, TARGET);
    await expect(page.locator('html')).toHaveAttribute('data-theme', TARGET);
    await expect(page.locator('#turbo-theme-css')).toHaveAttribute('href', new RegExp(`/${TARGET}\\.css$`));
    await expect.poll(() => held.length).toBe(1);

    await expect(waitForThemeApplied(page, TARGET, SHORT_TIMEOUT_MS)).rejects.toThrow(
      `Theme "${TARGET}" was not applied within ${SHORT_TIMEOUT_MS}ms`
    );

    await Promise.all(held.map((route) => route.abort()));
  });

  test('throws when data-theme is set but no theme stylesheet remains', async ({ page }) => {
    // The state #1410 reproduced: two quick switches can leave data-theme
    // on the second theme with every theme <link> removed.
    await page.goto('/');
    await clickThemeOption(page, TARGET);
    await waitForThemeApplied(page, TARGET);

    await page.evaluate(() => document.getElementById('turbo-theme-css')?.remove());
    await expect(page.locator('html')).toHaveAttribute('data-theme', TARGET);

    await expect(waitForThemeApplied(page, TARGET, SHORT_TIMEOUT_MS)).rejects.toThrow(
      `Theme "${TARGET}" was not applied within ${SHORT_TIMEOUT_MS}ms`
    );
  });

  test('throws when only data-theme changed and the sheet was never requested', async ({ page }) => {
    await page.goto('/');
    await waitForThemeApplied(page, 'catppuccin-mocha');

    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, TARGET);

    await expect(waitForThemeApplied(page, TARGET, SHORT_TIMEOUT_MS)).rejects.toThrow(
      `Theme "${TARGET}" was not applied within ${SHORT_TIMEOUT_MS}ms`
    );
  });

  test('resolves once the target theme has painted', async ({ page }) => {
    await page.goto('/');
    await clickThemeOption(page, TARGET);

    await waitForThemeApplied(page, TARGET);

    const painted = await page.evaluate(() => {
      const probe = document.createElement('div');
      probe.style.backgroundColor = 'var(--turbo-bg-base)';
      document.body.append(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    });
    // bulma-light --turbo-bg-base is #ffffff.
    expect(painted).toBe('rgb(255, 255, 255)');
  });
});
