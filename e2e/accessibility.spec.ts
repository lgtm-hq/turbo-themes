import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import {
  getContrastRatio,
  serveThemeCssWithoutExternalImports,
  waitForStylesheetLoad,
  waitForThemeApplied,
} from './helpers';

/**
 * Theme the site boots with (`BaseLayout.astro`). Passing it to
 * `waitForThemeApplied` makes the guard assert the theme stylesheet has
 * actually painted; without an id the helper only checks that
 * `--turbo-bg-base` is non-empty.
 */
const DEFAULT_THEME = 'catppuccin-mocha';

/**
 * Runs a strict WCAG AA accessibility scan using axe-core.
 * Includes A + AA tags and previously waived rules (contrast, target-size, etc.).
 *
 * @param page - The Playwright page instance to scan.
 * @returns The accessibility scan results.
 */
async function runAccessibilityScan(page: Page) {
  const accessibilityScanResults = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag21a', 'wcag22a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze();

  if (accessibilityScanResults.violations.length > 0) {
    console.error(
      'Accessibility violations found:',
      JSON.stringify(accessibilityScanResults.violations, null, 2)
    );
  }

  return accessibilityScanResults;
}

/**
 * Accessibility tests using axe-core.
 *
 * Tests:
 * - Homepage accessibility compliance
 * - Theme switching doesn't break accessibility
 * - Navigation accessibility
 * - Keyboard navigation support
 */
test.describe('Accessibility Tests @a11y', () => {
  // Skip on webkit due to timing issues with CSS loading and axe-core
  test.skip(({ browserName }) => browserName === 'webkit', 'Webkit has CSS timing issues with axe-core');

  test('should have no accessibility violations on homepage', async ({ homePage }) => {
    await homePage.page.emulateMedia({ reducedMotion: 'reduce' });
    await homePage.goto();
    await waitForThemeApplied(homePage.page, DEFAULT_THEME);

    await test.step('Run axe accessibility scan', async () => {
      const accessibilityScanResults = await runAccessibilityScan(homePage.page);
      expect(accessibilityScanResults.violations).toHaveLength(0);
    });
  });

  /**
   * Broad theme matrix for AA compliance: light/dark, soft/hard, and major vendors.
   */
  const themes = [
    'catppuccin-mocha',
    'catppuccin-latte',
    'dracula',
    'github-light',
    'github-dark',
    'nord',
    'solarized-light',
    'solarized-dark',
    'everforest-light-soft',
    'gruvbox-dark-soft',
    'rose-pine-dawn',
    'tokyo-night-light',
    'ayu-light',
    'bulma-light',
  ] as const;

  themes.forEach((theme) => {
    test(`should have no accessibility violations when switching to ${theme} theme`, async ({
      homePage,
    }) => {
      await homePage.page.emulateMedia({ reducedMotion: 'reduce' });
      await homePage.goto();

      await test.step(`Switch to ${theme} theme`, async () => {
        await homePage.switchToTheme(theme);
      });

      await test.step(`Run axe accessibility scan with ${theme} theme`, async () => {
        const accessibilityScanResults = await runAccessibilityScan(homePage.page);
        expect(accessibilityScanResults.violations).toHaveLength(0);
      });
    });
  });

  const aaPages = [
    { name: 'components', path: '/components/' },
    { name: 'themes', path: '/themes/' },
    { name: 'examples', path: '/examples/' },
    { name: 'docs', path: '/docs/' },
    { name: 'docs-quick-start', path: '/docs/getting-started/quick-start/' },
    { name: 'demo', path: '/demo/' },
  ] as const;

  for (const pageInfo of aaPages) {
    test(`should have no accessibility violations on ${pageInfo.name} page`, async ({
      basePage,
    }) => {
      await basePage.page.emulateMedia({ reducedMotion: 'reduce' });
      await basePage.page.goto(pageInfo.path);
      await basePage.page.waitForLoadState('domcontentloaded');
      // `#turbo-theme-css` is a separate <link>, so without this the scan can
      // sample pre-theme colors and report phantom contrast violations.
      await waitForThemeApplied(basePage.page, DEFAULT_THEME);

      await test.step(`Run axe accessibility scan on ${pageInfo.name}`, async () => {
        const accessibilityScanResults = await runAccessibilityScan(basePage.page);
        expect(accessibilityScanResults.violations).toHaveLength(0);
      });
    });
  }

  test('should have no accessibility violations with theme selector open', async ({
    homePage,
  }) => {
    await homePage.page.emulateMedia({ reducedMotion: 'reduce' });
    await homePage.goto();

    await test.step('Open theme dropdown', async () => {
      await homePage.page.getByTestId('theme-trigger').click();
      await expect(homePage.page.locator('#theme-menu[role="listbox"]')).toBeVisible();
    });

    await test.step('Run axe scan with open selector', async () => {
      const accessibilityScanResults = await runAccessibilityScan(homePage.page);
      expect(accessibilityScanResults.violations).toHaveLength(0);
    });
  });

  test('should have no accessibility violations with docs search open', async ({ basePage }) => {
    await basePage.page.emulateMedia({ reducedMotion: 'reduce' });
    await basePage.page.goto('/docs/');
    await basePage.page.waitForLoadState('domcontentloaded');

    await test.step('Open search UI', async () => {
      const searchTrigger = basePage.page.locator('button[aria-label="Search"]').first();
      await searchTrigger.click();
      await expect(
        basePage.page.locator('#search-modal[role="dialog"], #search-menu[role="dialog"]').first()
      ).toBeVisible({ timeout: 5000 });
    });

    await test.step('Run axe scan with search open', async () => {
      const accessibilityScanResults = await runAccessibilityScan(basePage.page);
      expect(accessibilityScanResults.violations).toHaveLength(0);
    });
  });

  /**
   * Wide theme sample for showcase contrast + axe AA.
   */
  const showcaseThemes = [
    'catppuccin-latte',
    'catppuccin-mocha',
    'dracula',
    'github-light',
    'github-dark',
    'solarized-light',
    'everforest-light-soft',
    'rose-pine-dawn',
    'ayu-light',
    'bulma-light',
  ] as const;

  /** WCAG 2.x AA minimum contrast ratio for normal-size text. */
  const MIN_CONTRAST_NORMAL_TEXT = 4.5;

  test.describe('Showcase homepage per-theme audit', () => {
    showcaseThemes.forEach((theme) => {
      test(`should have no axe or contrast violations on homepage under ${theme}`, async ({
        homePage,
      }) => {
        // Reduced motion keeps reveal animations from racing the scans
        // (axe skips text while its reveal animation holds opacity at 0).
        await homePage.page.emulateMedia({ reducedMotion: 'reduce' });
        await serveThemeCssWithoutExternalImports(homePage.page);
        try {
          await homePage.goto();

          await test.step(`Switch to ${theme} theme`, async () => {
            await homePage.switchToTheme(theme);
            await waitForStylesheetLoad(homePage.getThemeCss());
            await waitForThemeApplied(homePage.page, theme);
          });

          await test.step('Run axe accessibility scan', async () => {
            const accessibilityScanResults = await runAccessibilityScan(homePage.page);
            expect(accessibilityScanResults.violations).toHaveLength(0);
          });

          await test.step('Run axe color-contrast scan on the showcase content', async () => {
            const contrastScanResults = await new AxeBuilder({ page: homePage.page })
              .include('.showcase-page')
              .withRules(['color-contrast'])
              .analyze();

            if (contrastScanResults.violations.length > 0) {
              console.error(
                'Color-contrast violations found:',
                JSON.stringify({ theme, violations: contrastScanResults.violations }, null, 2)
              );
            }
            expect(contrastScanResults.violations).toHaveLength(0);
          });

          await test.step('Verify contrast of decorative showcase text', async () => {
            // Targeted checks for text axe skips or approximates: the marquee
            // names live inside aria-labelled buttons, and the badge/feature
            // copy sits on translucent color-mix backgrounds.
            const decorativeText = {
              badge: homePage.page.locator('.showcase-badge'),
              'marquee theme name': homePage.page.locator('.showcase-marquee-name').first(),
              'feature card title': homePage.page.locator('.showcase-feature h3').first(),
              'feature card description': homePage.page.locator('.showcase-feature p').first(),
            };

            for (const [label, locator] of Object.entries(decorativeText)) {
              const ratio = await getContrastRatio(locator);
              expect(
                ratio,
                `${label} contrast ratio under ${theme} (got ${ratio.toFixed(2)})`
              ).toBeGreaterThanOrEqual(MIN_CONTRAST_NORMAL_TEXT);
            }
          });
        } finally {
          await homePage.page.unrouteAll({ behavior: 'ignoreErrors' });
        }
      });
    });
  });

  test.describe('Showcase keyboard operability', () => {
    test.beforeEach(async ({ homePage }) => {
      // Freeze marquee/reveal animations so focus targets are stable.
      await homePage.page.emulateMedia({ reducedMotion: 'reduce' });
      await homePage.goto();
    });

    test('should reach preview tabs and marquee theme buttons in tab order', async ({
      homePage,
    }) => {
      const page = homePage.page;

      await test.step('Tab from the hero CTA lands on the active preview tab', async () => {
        await page.getByTestId('home-cta-explore-themes').focus();
        await page.keyboard.press('Tab');
        await expect(homePage.getPreviewTab('overview')).toBeFocused();
      });

      await test.step('Inactive tabs are out of the tab order (roving tabindex)', async () => {
        await expect(homePage.getPreviewTab('components')).toHaveAttribute('tabindex', '-1');
        await expect(homePage.getPreviewTab('themes')).toHaveAttribute('tabindex', '-1');
      });

      await test.step('Tab continues into the active panel, then the marquee', async () => {
        await page.keyboard.press('Tab');
        await expect(page.getByTestId('home-preview-code-copy')).toBeFocused();

        // Capture the expected first marquee card before Tab so a new
        // focusable in the overview panel cannot silently retarget :focus.
        const firstMarqueeCard = page.locator('.showcase-marquee-card').first();
        await page.keyboard.press('Tab');
        await expect(firstMarqueeCard).toBeFocused();
        await expect(firstMarqueeCard).toHaveAttribute('data-theme-preview', /.+/);
      });
    });

    test('should operate preview tabs with the ARIA tablist keyboard pattern', async ({
      homePage,
    }) => {
      const page = homePage.page;
      const overviewTab = homePage.getPreviewTab('overview');
      const componentsTab = homePage.getPreviewTab('components');
      const themesTab = homePage.getPreviewTab('themes');

      await test.step('Arrow keys move focus without changing the selection', async () => {
        await overviewTab.focus();
        await page.keyboard.press('ArrowRight');

        await expect(componentsTab).toBeFocused();
        await expect(componentsTab).toHaveAttribute('tabindex', '0');
        await expect(overviewTab).toHaveAttribute('aria-selected', 'true');
        await expect(homePage.getPreviewPanel('overview')).toBeVisible();
      });

      await test.step('Space activates the focused tab', async () => {
        await page.keyboard.press('Space');

        await expect(componentsTab).toHaveAttribute('aria-selected', 'true');
        await expect(homePage.getPreviewPanel('components')).toBeVisible();
        await expect(homePage.getPreviewPanel('overview')).toBeHidden();
      });

      await test.step('Enter activates the next tab', async () => {
        await page.keyboard.press('ArrowRight');
        await expect(themesTab).toBeFocused();
        await page.keyboard.press('Enter');

        await expect(themesTab).toHaveAttribute('aria-selected', 'true');
        await expect(homePage.getPreviewPanel('themes')).toBeVisible();
        await expect(homePage.getPreviewPanel('components')).toBeHidden();
      });

      await test.step('Arrow keys wrap around the tablist', async () => {
        await page.keyboard.press('ArrowRight');
        await expect(overviewTab).toBeFocused();

        await page.keyboard.press('ArrowLeft');
        await expect(themesTab).toBeFocused();
      });

      await test.step('Home and End jump to the first and last tab', async () => {
        await page.keyboard.press('Home');
        await expect(overviewTab).toBeFocused();

        await page.keyboard.press('End');
        await expect(themesTab).toBeFocused();
      });
    });

    test('should apply a marquee theme with the keyboard', async ({ homePage }) => {
      const page = homePage.page;
      await serveThemeCssWithoutExternalImports(page);
      try {
        const card = homePage.getMarqueeThemeCard('dracula');

        await test.step('Focus the marquee card and press Enter', async () => {
          await card.focus();
          await expect(card).toBeFocused();
          await page.keyboard.press('Enter');
        });

        await test.step('Verify the theme is applied through the selector pipeline', async () => {
          await expect(page.locator('html')).toHaveAttribute('data-theme', 'dracula');
          await expect(card).toHaveAttribute('aria-pressed', 'true');
        });
      } finally {
        await page.unrouteAll({ behavior: 'ignoreErrors' });
      }
    });

    test('should disable marquee and reveal animation under reduced motion', async ({
      homePage,
    }) => {
      const page = homePage.page;

      await test.step('Marquee rows do not animate', async () => {
        await expect(page.locator('.showcase-marquee-left')).toHaveCSS('animation-name', 'none');
        await expect(page.locator('.showcase-marquee-right')).toHaveCSS('animation-name', 'none');
      });

      await test.step('Hero reveal text is immediately visible', async () => {
        const badge = page.locator('.showcase-badge');
        await expect(badge).toHaveCSS('animation-name', 'none');
        await expect(badge).toHaveCSS('opacity', '1');
      });

      await test.step('Scroll-reveal cards are revealed without animation', async () => {
        const feature = page.locator('.showcase-feature[data-showcase-reveal]').first();
        await expect(feature).toHaveClass(/is-visible/);
        await expect(feature).toHaveCSS('opacity', '1');
      });
    });
  });

  test('should have proper ARIA attributes on navigation', async ({ basePage }) => {
    await basePage.goto('/');

    await test.step('Verify navigation has proper ARIA roles', async () => {
      const nav = basePage.page.getByRole('navigation');
      await expect(nav).toBeVisible();
    });

    await test.step('Verify links have proper ARIA attributes', async () => {
      const links = await basePage.getAllNavLinks();

      // Check that links are accessible (they have implicit link role)
      await expect(links.home).toBeVisible();
      await expect(links.components).toBeVisible();
      await expect(links.themes).toBeVisible();

      // Verify active link has aria-current="page"
      // On the homepage, the navigation should always have an active link indicating the current page
      const activeLink = basePage.page.locator('nav a.nav-link.active');
      await expect(activeLink).toHaveCount(1);
      await expect(activeLink.first()).toHaveAttribute('aria-current', 'page');
    });
  });

  /**
   * Regression for #1427: Noir painted every page body near-black with
   * near-white ink whatever the theme, so light themes put dark theme ink on a
   * black page and near-white docs headings on light article surfaces. The
   * page surface and ink must come from the active theme's tokens on every
   * page type and width, and body text, headings and outline buttons must
   * clear WCAG 2.2 AA. Dracula, not the default mocha, stands in for dark
   * themes so a missed theme swap cannot pass by accident.
   */
  test.describe('Body and headings follow the theme', () => {
    const bodyThemes = ['catppuccin-latte', 'github-light', 'ayu-light', 'dracula'] as const;
    const bodyPages = [
      { name: 'home', path: '/' },
      { name: 'components', path: '/components/' },
      { name: 'docs', path: '/docs/' },
      { name: 'docs-quick-start', path: '/docs/getting-started/quick-start/' },
      { name: 'examples', path: '/examples/' },
      { name: 'themes', path: '/themes/' },
      { name: 'demo', path: '/demo/' },
    ] as const;
    /** Pages whose main content has at least one visible `.btn-outline`. */
    const PAGES_WITH_OUTLINE_BUTTONS: ReadonlySet<string> = new Set([
      '/',
      '/components/',
      '/examples/',
      '/themes/',
      '/demo/',
    ]);
    const bodyViewports = [
      { name: 'desktop', width: 1280, height: 800 },
      { name: 'mobile', width: 390, height: 844 },
    ] as const;

    /**
     * Headings that site.css deliberately recolours with another theme token
     * (display titles in text-primary, eyebrow labels in text-secondary or
     * tertiary, docs article headings). Every other heading must use its
     * `--turbo-heading-hN` token; these are checked for contrast only.
     */
    const DISPLAY_HEADING_OVERRIDES = [
      '.showcase-headline',
      '.showcase-feature h3',
      '.site-headline',
      '.main .page-title',
      '.component-panel > h2',
      '.component-preview > h3',
      '.docs-landing-category h2',
      '.docs-title',
      '.docs-body :is(h2, h3, h4)',
      '.docs-toc-title',
      '.examples-category',
      '.example-title',
      '.examples-cta h2',
      '.sidebar-title',
      '.theme-name',
      '.color-palette h3',
      '.theme-preview-section h3',
      '.css-variables-section h3',
      '.card-title',
    ].join(', ');

    /** WCAG 2.x AA minimum contrast ratio for large text (24px, or 18.66px bold). */
    const MIN_CONTRAST_LARGE_TEXT = 3;

    for (const viewport of bodyViewports) {
      for (const theme of bodyThemes) {
        for (const pageInfo of bodyPages) {
          test(`should paint ${pageInfo.name} body and headings from ${theme} tokens at ${viewport.name} width`, async ({
            basePage,
          }) => {
            const page = basePage.page;
            await page.setViewportSize({ width: viewport.width, height: viewport.height });
            await page.emulateMedia({ reducedMotion: 'reduce' });
            await page.addInitScript((id) => {
              localStorage.setItem('turbo-theme', id);
            }, theme);
            await page.goto(pageInfo.path);
            await page.waitForLoadState('domcontentloaded');
            await waitForThemeApplied(page, theme);

            await test.step('Body background and ink equal the theme tokens', async () => {
              // Resolve the tokens through the cascade so hex and rgb() compare equal.
              const tokens = await page.evaluate(() => {
                const probe = document.createElement('span');
                probe.style.color = 'var(--turbo-text-primary)';
                probe.style.backgroundColor = 'var(--turbo-bg-base)';
                document.documentElement.appendChild(probe);
                const style = getComputedStyle(probe);
                const resolved = { bg: style.backgroundColor, text: style.color };
                probe.remove();
                return resolved;
              });
              const body = page.locator('body');
              await expect(body).toHaveCSS('background-color', tokens.bg);
              await expect(body).toHaveCSS('color', tokens.text);
            });

            await test.step('Body text meets AA contrast', async () => {
              const ratio = await getContrastRatio(page.locator('body'));
              expect(
                ratio,
                `body text on ${pageInfo.path} under ${theme} (got ${ratio.toFixed(2)})`
              ).toBeGreaterThanOrEqual(MIN_CONTRAST_NORMAL_TEXT);
            });

            const headings = page.locator('main :is(h1, h2, h3, h4, h5, h6):visible');

            await test.step('Headings without a display override use their heading token', async () => {
              const mismatches = await headings.evaluateAll((els, overrides) => {
                const out: string[] = [];
                for (const el of els) {
                  if (el.matches(overrides)) continue;
                  // Resolve the token beside the heading so scoped previews resolve
                  // their own theme, then read it in a fresh element (no stale style).
                  const probe = document.createElement('span');
                  probe.setAttribute(
                    'style',
                    `color: var(--turbo-heading-${el.tagName.toLowerCase()}) !important`
                  );
                  el.parentElement?.appendChild(probe);
                  const expected = getComputedStyle(probe).color;
                  probe.remove();
                  const actual = getComputedStyle(el).color;
                  if (actual !== expected) {
                    const text = (el.textContent ?? '').trim().slice(0, 40);
                    out.push(`${el.tagName.toLowerCase()} "${text}" is ${actual}, token ${expected}`);
                  }
                }
                return out;
              }, DISPLAY_HEADING_OVERRIDES);
              expect(mismatches, `headings off their token on ${pageInfo.path} under ${theme}`).toEqual(
                []
              );
            });

            await test.step('Visible headings meet AA contrast', async () => {
              const count = await headings.count();
              expect(count, `headings on ${pageInfo.path}`).toBeGreaterThan(0);

              const failures: string[] = [];
              for (const heading of await headings.all()) {
                const { isLarge, label } = await heading.evaluate((el) => {
                  const style = getComputedStyle(el);
                  const px = Number.parseFloat(style.fontSize);
                  const bold = Number(style.fontWeight) >= 700;
                  return {
                    isLarge: px >= 24 || (bold && px >= 18.66),
                    label: `${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 40)}"`,
                  };
                });
                const minimum = isLarge ? MIN_CONTRAST_LARGE_TEXT : MIN_CONTRAST_NORMAL_TEXT;
                const ratio = await getContrastRatio(heading);
                if (ratio < minimum) {
                  failures.push(`${label} ${ratio.toFixed(2)} < ${minimum}`);
                }
              }
              expect(failures, `headings below AA on ${pageInfo.path} under ${theme}`).toEqual([]);
            });

            await test.step('Outline buttons keep AA ink, border and focus ring', async () => {
              // `.btn-outline` is transparent, so its ink, border and focus ring
              // all sit on the page surface this issue changed.
              const outlines = page.locator('main .btn-outline:visible');
              // Pages known to carry outline buttons must find some, so this
              // step cannot pass because a selector stopped matching.
              if (PAGES_WITH_OUTLINE_BUTTONS.has(pageInfo.path)) {
                expect(
                  await outlines.count(),
                  `visible outline buttons on ${pageInfo.path}`
                ).toBeGreaterThan(0);
              }
              const failures: string[] = [];
              for (const button of await outlines.all()) {
                const label = ((await button.textContent()) ?? '').trim().slice(0, 30);
                const ratio = await getContrastRatio(button);
                if (ratio < MIN_CONTRAST_NORMAL_TEXT) {
                  failures.push(`"${label}" ink ${ratio.toFixed(2)} < ${MIN_CONTRAST_NORMAL_TEXT}`);
                }
                // Border and focus ring share the audited ink, so they clear 3:1.
                const { color, border } = await button.evaluate((el) => {
                  const style = getComputedStyle(el);
                  return { color: style.color, border: style.borderTopColor };
                });
                if (border !== color) failures.push(`"${label}" border ${border} != ink ${color}`);
              }
              if (failures.length === 0 && (await outlines.count()) > 0) {
                const first = outlines.first();
                await first.focus();
                const { color, outline } = await first.evaluate((el) => ({
                  color: getComputedStyle(el).color,
                  outline: el.matches(':focus-visible') ? getComputedStyle(el).outlineColor : 'none',
                }));
                if (outline !== color) failures.push(`focus ring ${outline} != ink ${color}`);
              }
              expect(failures, `outline buttons on ${pageInfo.path} under ${theme}`).toEqual([]);
            });
          });
        }
      }
    }
  });

  /**
   * Regression for #741: Noir `html:root a` used to paint accent ink on
   * `<a class="btn btn-primary">`, making pastel-gradient CTAs unreadable.
   *
   * Regression for #752: the light-theme half of the same failure. `axe`
   * approximates a gradient background with a single flat colour, so it misses
   * a CTA that only fails at one end of `--gradient-primary`. `getContrastRatio`
   * returns the WORST stop, which is what actually caught latte at 2.47:1 —
   * both assertions run, and the light themes here were scoped out in #746
   * pending the audited `--turbo-text-on-brand` token.
   */
  test.describe('btn-primary anchor contrast', () => {
    const btnThemes = [
      'catppuccin-frappe',
      'catppuccin-latte',
      'catppuccin-mocha',
      'github-light',
      'github-dark',
      'dracula',
      'solarized-light',
      'rose-pine-dawn',
      'nord',
    ] as const;

    btnThemes.forEach((theme) => {
      test(`should keep home and examples primary CTA contrast under ${theme}`, async ({
        homePage,
      }) => {
        await homePage.page.emulateMedia({ reducedMotion: 'reduce' });
        await serveThemeCssWithoutExternalImports(homePage.page);
        try {
          await homePage.goto();
          await homePage.switchToTheme(theme);
          await waitForStylesheetLoad(homePage.getThemeCss());
          await waitForThemeApplied(homePage.page, theme);

          /**
           * Assert a CTA is AA-legible two ways: axe's own `color-contrast`
           * rule, and the worst-stop ratio that axe cannot see.
           */
          const expectCtaContrast = async (testId: string): Promise<void> => {
            const cta = homePage.page.getByTestId(testId);
            await expect(cta).toBeVisible();
            const results = await new AxeBuilder({ page: homePage.page })
              .include(`[data-testid="${testId}"]`)
              .withRules(['color-contrast'])
              .analyze();
            expect(results.violations, JSON.stringify(results.violations)).toHaveLength(0);

            const ratio = await getContrastRatio(cta);
            expect(
              ratio,
              `${testId} worst gradient stop under ${theme} (got ${ratio.toFixed(2)})`
            ).toBeGreaterThanOrEqual(MIN_CONTRAST_NORMAL_TEXT);
          };

          await test.step('Homepage Get started CTA meets AA contrast', async () => {
            await expectCtaContrast('home-cta-get-started');
          });

          await test.step('Examples page primary CTA meets AA contrast', async () => {
            await homePage.page.goto('/examples/');
            await homePage.page.waitForLoadState('domcontentloaded');
            await waitForThemeApplied(homePage.page, theme);
            await expectCtaContrast('examples-cta-contribute');
          });
        } finally {
          await homePage.page.unrouteAll({ behavior: 'ignoreErrors' });
        }
      });
    });
  });
});
