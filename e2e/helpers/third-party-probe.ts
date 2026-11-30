import type { Page, Request } from '@playwright/test';

/**
 * Error Chromium reports for a request a route aborted with
 * `blockedbyclient` (it may carry a suffix such as `.Inspector`).
 */
export const BLOCKED_BY_FIXTURE = /^net::ERR_BLOCKED_BY_CLIENT\b/;

/**
 * Sends one third-party request from the page and reports what happened.
 *
 * Tests the isolating fixture by its behaviour rather than its source: a
 * fixture that isolates only under some condition fails wherever that
 * condition does not hold. The fixture aborts with `blockedbyclient`, which
 * is told apart from a CI egress block or an offline machine (those fail
 * with a DNS or connection error instead).
 *
 * @param page - A page already on the test server.
 * @returns The request's failure text, or `'finished'` if it got a response.
 */
export async function probeThirdPartyRequest(page: Page): Promise<string> {
  const url = `https://fonts.googleapis.com/css2?family=Inter&probe=${Date.now()}`;
  const isProbe = (request: Request): boolean => request.url() === url;
  const outcome = Promise.race([
    page
      .waitForEvent('requestfailed', isProbe)
      .then((request) => request.failure()?.errorText ?? 'failed'),
    page.waitForEvent('requestfinished', isProbe).then(() => 'finished'),
  ]);
  await page.evaluate((target) => {
    void fetch(target, { mode: 'no-cors' }).catch(() => undefined);
  }, url);
  return outcome;
}
