import {
  BLOCKED_BY_FIXTURE,
  probeThirdPartyRequest,
} from '../../../e2e/helpers/third-party-probe';
import { expect, test } from '../../test-utils';

/**
 * The example fixture isolates the browser context (#1509). Checked by
 * behaviour, so a fixture that isolates only under some condition fails
 * wherever that condition does not hold.
 */
test.describe('Example fixture third-party isolation', () => {
  test('aborts third-party requests', async ({ examplePage }) => {
    await examplePage.goto('/examples/bootstrap/');

    expect(await probeThirdPartyRequest(examplePage)).toMatch(BLOCKED_BY_FIXTURE);
  });
});
