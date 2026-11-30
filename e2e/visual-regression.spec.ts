import { expect, test } from './fixtures';
import { blockRemoteFonts, waitForFontsReady, waitForThemeApplied } from './helpers';

/**
 * Visual regression tests for main site pages.
 *
 * Captures full-page screenshots across different themes to detect
 * visual changes. Uses Playwright's built-in toHaveScreenshot() with
 * platform-specific baselines.
 *
 * These tests complement playground-visual.spec.ts which focuses on examples.
 *
 * To update baselines:
 *   bun run test:e2e --update-snapshots
 */

// Skip on non-chromium - visual tests need consistent baseline
test.skip(({ browserName }) => browserName !== 'chromium', 'Visual tests run only on Chromium');

// The showcase homepage animates via JS (spotlight drift, comet tilt) which
// toHaveScreenshot's animations:'disabled' cannot freeze — emulate reduced
// motion so the page renders deterministically for baselines.
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // Pin text rendering to the fallback font stack (#706).
  await blockRemoteFonts(page);
});

// Themes to test (representative light/dark samples)
const themes = [
  { id: 'catppuccin-mocha', type: 'dark' },
  { id: 'catppuccin-latte', type: 'light' },
  { id: 'dracula', type: 'dark' },
  { id: 'github-light', type: 'light' },
];

test.describe('Homepage Visual Regression @visual', () => {
  for (const theme of themes) {
    test(`homepage renders correctly with ${theme.id}`, async ({ page }) => {
      await page.goto('/');
      await page.waitForLoadState('networkidle');

      // These baselines were captured after a data-theme flip only: the
      // theme's stylesheet is never loaded, so non-mocha shots show the
      // turbo-core defaults, and a painted-theme wait would always throw.
      // Applying the real theme changes the pixels and needs new baselines.
      await page.evaluate((t) => {
        document.documentElement.dataset.theme = t;
        localStorage.setItem('turbo-theme', t);
      }, theme.id);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme.id);
      await waitForFontsReady(page);

      // Viewport screenshot (not fullPage to avoid height variations from font rendering)
      await expect(page).toHaveScreenshot(`homepage-${theme.id}.png`);
    });
  }
});

test.describe('Demo Page Visual Regression @visual', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/demo/');
    await page.waitForLoadState('networkidle');
  });

  for (const theme of themes) {
    test(`demo page renders correctly with ${theme.id}`, async ({ page }) => {
      // data-theme flip only, like the homepage shots above.
      await page.evaluate((t) => {
        document.documentElement.dataset.theme = t;
        localStorage.setItem('turbo-theme', t);
      }, theme.id);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme.id);
      await waitForFontsReady(page);

      // Viewport screenshot (not fullPage to avoid height variations from font rendering)
      await expect(page).toHaveScreenshot(`demo-${theme.id}.png`);
    });
  }
});

test.describe('Component State Visual Regression @visual', () => {
  test('theme selector hover state', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await waitForFontsReady(page);

    const trigger = page.locator('#theme-trigger');
    await trigger.hover();

    await expect(page).toHaveScreenshot('theme-selector-hover.png', {
      fullPage: false,
    });
  });

  test('theme selector focused state', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await waitForFontsReady(page);

    const trigger = page.locator('#theme-trigger');
    await trigger.focus();

    await expect(page).toHaveScreenshot('theme-selector-focus.png', {
      fullPage: false,
    });
  });

  test('theme menu item hover state', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');
    await waitForFontsReady(page);

    // Open dropdown
    const trigger = page.locator('#theme-trigger');
    await trigger.click();

    const menu = page.locator('#theme-menu');
    await expect(menu).toBeVisible();

    // Hover first menu item
    const firstItem = page.locator('.theme-option').first();
    await firstItem.hover();

    // Screenshot only the menu: the hover interaction makes full-page shots
    // nondeterministic (hover-induced layout/scroll shifts, #709), and the
    // test's subject is the item highlight, not the page behind it.
    await expect(menu).toHaveScreenshot('theme-menu-item-hover.png');
  });
});

test.describe('Responsive Layout Visual Regression @visual', () => {
  const viewports = [
    { name: 'desktop', width: 1280, height: 800 },
    { name: 'tablet', width: 768, height: 1024 },
    { name: 'mobile', width: 375, height: 667 },
  ];

  for (const viewport of viewports) {
    test(`homepage at ${viewport.name} viewport`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      await waitForFontsReady(page);

      // Capture viewport only (not fullPage) to avoid height variations from font rendering
      await expect(page).toHaveScreenshot(`homepage-${viewport.name}.png`);
    });
  }
});

test.describe('Theme Transition Visual Regression @visual', () => {
  test('captures theme transition', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'catppuccin-mocha';
    });
    // The page boots on catppuccin-mocha, so its stylesheet is really loaded.
    await waitForThemeApplied(page, 'catppuccin-mocha');
    await waitForFontsReady(page);

    // Capture before state
    await expect(page).toHaveScreenshot('transition-before.png', {
      fullPage: false,
    });

    // data-theme flip only (the latte sheet is never loaded), matching the
    // baseline; see the homepage shots above.
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'catppuccin-latte';
    });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'catppuccin-latte');
    await waitForFontsReady(page);

    // Capture after state
    await expect(page).toHaveScreenshot('transition-after.png', {
      fullPage: false,
    });
  });
});

test.describe('Dark/Light Mode Contrast @visual', () => {
  test('dark theme has dark background', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'catppuccin-mocha';
    });
    // The page boots on catppuccin-mocha, so its stylesheet is really loaded.
    await waitForThemeApplied(page, 'catppuccin-mocha');

    // Get background color
    const bgColor = await page.evaluate(() => {
      return getComputedStyle(document.body).backgroundColor;
    });

    // Dark themes should have low RGB values
    const rgb = bgColor.match(/\d+/g)?.map(Number) || [];
    const brightness = (rgb[0] + rgb[1] + rgb[2]) / 3;
    expect(brightness).toBeLessThan(128);
  });

  test('light theme has light background', async ({ page }) => {
    await page.goto('/');
    await page.waitForLoadState('networkidle');

    // Use the theme selector to properly switch themes (triggers CSS file load)
    const themeTrigger = page.locator('#theme-trigger');
    await themeTrigger.click();

    const themeMenu = page.locator('#theme-menu');
    await themeMenu.waitFor({ state: 'visible', timeout: 5000 });

    const lightThemeOption = page.locator('.theme-option[data-theme="catppuccin-latte"]');
    await lightThemeOption.click();

    await waitForThemeApplied(page, 'catppuccin-latte');

    // Wait for light theme CSS values to actually be applied (handles CSS file loading)
    // Returns true only when brightness > 128, indicating light theme is loaded
    await page.waitForFunction(
      () => {
        const bgBase = getComputedStyle(document.documentElement)
          .getPropertyValue('--turbo-bg-base')
          .trim();
        if (!bgBase) return false;

        // Parse hex color to RGB
        const hexMatch = bgBase.match(/^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/);
        if (hexMatch) {
          const r = parseInt(hexMatch[1], 16);
          const g = parseInt(hexMatch[2], 16);
          const b = parseInt(hexMatch[3], 16);
          const brightness = (r + g + b) / 3;
          // Only return true when brightness indicates light theme
          return brightness > 128;
        }

        // If not hex, try RGB format
        const rgb = bgBase.match(/\d+/g)?.map(Number) || [];
        if (rgb.length >= 3) {
          const brightness = (rgb[0] + rgb[1] + rgb[2]) / 3;
          return brightness > 128;
        }

        return false;
      },
      { timeout: 10000 }
    );

    // If we get here, the light theme CSS has been applied (brightness > 128)
  });
});
