import { test as base, expect } from './fixtures';
import { type BlackholeWorkerFixtures, fontHostBlackhole } from './helpers/font-host-blackhole';

/**
 * Font-host hang regression (#1478).
 *
 * The font hosts hang below Playwright routing (see
 * `helpers/font-host-blackhole.ts`); the isolating fixture must still let
 * the page reach `load`.
 */

const test = base.extend<object, BlackholeWorkerFixtures>(fontHostBlackhole);

test.describe('Font hosts hanging @smoke @a11y', () => {
  test('home page reaches load', async ({ page }) => {
    await page.goto('/');

    await expect(page.locator('body')).toBeVisible();
  });
});
