import {
  type BlackholeWorkerFixtures,
  FONT_HOSTS,
  fontHostBlackhole,
} from '../../../e2e/helpers/font-host-blackhole';
import { test as base, expect } from '../../test-utils';

/**
 * Font-host hang regression for the example tests (#1509).
 *
 * The Bootstrap example loads theme CSS that `@import`s Google Fonts. With
 * the font hosts hanging below Playwright routing, the example fixture's
 * isolation must still let the page reach `load`.
 */

const test = base.extend<object, BlackholeWorkerFixtures>(fontHostBlackhole);

test.describe('Bootstrap example with font hosts hanging', () => {
  test('reaches load', async ({ examplePage }) => {
    const fontRequests: string[] = [];
    examplePage.on('request', (request) => {
      if (FONT_HOSTS.includes(new URL(request.url()).hostname)) fontRequests.push(request.url());
    });

    await examplePage.goto('/examples/bootstrap/');

    await expect(examplePage.locator('#theme-selector')).toBeVisible();
    // The page does ask for the web fonts, so the check is not vacuous.
    expect(fontRequests).not.toEqual([]);
  });
});
