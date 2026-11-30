import type { Page, Route } from '@playwright/test';

import { expect, test } from './fixtures';
import { serveThemeCssWithoutExternalImports, waitForThemeApplied } from './helpers';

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
    await serveThemeCssWithoutExternalImports(page);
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
    // Strip the stylesheet's Google Fonts @imports so a stalled font host
    // cannot hold the sheet back.
    await serveThemeCssWithoutExternalImports(page);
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
  /*
   * Historical mixed state (#1078, run 37178328398, job 111365544233:
   * https://github.com/lgtm-hq/turbo-themes/actions/runs/37178328398/job/111365544233).
   * After switching to bulma-light, axe scanned `.showcase-marquee-name`
   * with foreground #cdd6f4 (catppuccin-mocha text) on background #f5f5f5
   * (the light swatch): contrast 1.32 against the required 4.5:1. Tokens had
   * already switched; the text was still on the previous colour because
   * `site.css` only shortens transitions to 0.01ms under reduced motion, so
   * real elements change one animation tick after the tokens. Here a
   * transition delay holds the marquee text on its old colour on purpose,
   * so readiness must keep failing until the real element has painted.
   */
  test('throws while real marquee text still shows the previous theme colour', async ({ page }) => {
    await serveThemeCssWithoutExternalImports(page);
    await page.goto('/');
    await waitForThemeApplied(page, 'catppuccin-mocha');
    await page.addStyleTag({
      content: '.showcase-marquee-name { transition: color 0s linear 60s !important; }',
    });

    await clickThemeOption(page, TARGET);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const swatch = document.querySelector('.showcase-marquee-swatch');
          return swatch ? getComputedStyle(swatch).backgroundColor : '';
        })
      )
      .toBe('rgb(255, 255, 255)');
    await expect(page.locator('.showcase-marquee-name').first()).toHaveCSS('color', 'rgb(205, 214, 244)');

    const failure = waitForThemeApplied(page, TARGET, SHORT_TIMEOUT_MS);
    await expect(failure).rejects.toThrow(`Theme "${TARGET}" was not applied within ${SHORT_TIMEOUT_MS}ms`);
    await expect(failure).rejects.toThrow('.showcase-marquee-name text is "rgb(205, 214, 244)", expected #363636');
  });

  /*
   * Expected failure until #1427: under Noir, `body` background and text and
   * the section headings keep Noir's fixed colours instead of following the
   * theme, so readiness cannot assert them yet. When #1427 lands this test
   * starts passing, Playwright reports "expected to fail, but passed", and
   * these assertions should move into `inspectThemeApplication`.
   */
  test('body and headings follow the theme (expected to fail until #1427)', async ({ page }) => {
    test.fail(true, 'body and headings do not follow the theme under Noir yet (#1427)');
    await serveThemeCssWithoutExternalImports(page);
    await page.goto('/');
    await clickThemeOption(page, TARGET);
    await waitForThemeApplied(page, TARGET);

    // bulma-light: --turbo-bg-base #ffffff, --turbo-text-primary #363636.
    await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(255, 255, 255)', { timeout: 1000 });
    await expect(page.locator('body')).toHaveCSS('color', 'rgb(54, 54, 54)', { timeout: 1000 });
    await expect(page.locator('h2').first()).toHaveCSS('color', 'rgb(54, 54, 54)', { timeout: 1000 });
  });
});
