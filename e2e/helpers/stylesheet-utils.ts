/**
 * Stylesheet utility functions for E2E tests.
 * Helpers for waiting on CSS stylesheet loading and theme application.
 *
 * Both re-export the single implementations, which fail on load errors and
 * timeouts instead of letting the test continue (#1078).
 */

export { waitForStylesheetLoad } from '../helpers';
export { waitForThemeApplied } from './theme-applied';
