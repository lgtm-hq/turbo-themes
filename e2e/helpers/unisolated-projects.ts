import { isIsolatingLaunch, type LaunchOptionsWithArgs } from './isolated-browser';

/**
 * The only projects that launch their browser unisolated (#1516), and the
 * check both isolating fixtures run against their project.
 *
 * This module names no browser-automation package, so the configs can
 * import it without loading Playwright's test runner.
 */

/**
 * Whether baseline-screenshot tests keep live third-party requests here.
 *
 * macOS visual baselines were captured locally with the web fonts loaded
 * (#839), so tests that compare against a baseline screenshot keep the
 * network off Linux to keep matching them. Linux baselines were captured
 * with third-party hosts blocked (harden-runner egress policy), so
 * isolation does not change them.
 */
export const BASELINES_KEEP_NETWORK = process.platform !== 'linux';

/** Spec files whose tests compare against baseline screenshots. */
export const BASELINE_SPECS: ReadonlySet<string> = new Set([
  'visual-regression.spec.ts',
  'playground-visual.spec.ts',
]);

/** Name of the project that runs the baseline tests unisolated. */
export const BASELINE_PROJECT = 'chromium-baselines';

/** Tag of the tests the baseline exception applies to. */
export const BASELINE_TAG = '@visual';

/**
 * Whether a test keeps live third-party requests.
 *
 * The exception is by spec file, not by the `@visual` tag alone: some
 * `@visual` tests take no screenshot and must stay isolated everywhere.
 *
 * @param tags - The running test's tags.
 * @param file - Path of the running spec file.
 * @returns True when isolation is skipped for this test.
 */
export function keepsThirdPartyNetwork(tags: readonly string[], file: string): boolean {
  return (
    BASELINES_KEEP_NETWORK &&
    tags.includes(BASELINE_TAG) &&
    BASELINE_SPECS.has(file.split(/[\\/]/).pop() ?? '')
  );
}

/**
 * Matches the grep title of a test without the baseline tag, so the
 * baseline project, which runs only the baseline spec files, leaves those
 * tests to the isolated project.
 */
export const NOT_BASELINE_TAG = /^(?![\s\S]*@visual(?=\s|$))/;

/**
 * Escapes text for use in a regular expression.
 *
 * @param text - Literal text.
 * @returns The text with every regex metacharacter escaped.
 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches Playwright's grep title (project, file path, describe titles,
 * test title and tags, space-separated) of a test the baseline exception
 * applies to: in a baseline spec file and tagged `@visual`.
 */
export const BASELINE_TEST = new RegExp(
  `(?:^|[\\s/\\\\])(?:${[...BASELINE_SPECS].map(escapeRegExp).join('|')})\\s(?:.*\\s)?${BASELINE_TAG}(?=\\s|$)`
);

/**
 * Specs that exist to reach third-party hosts. They skip themselves unless
 * `RUN_EXTERNAL=1`; only then do they get their own unisolated project.
 */
export const EXTERNAL_SPECS: ReadonlySet<string> = new Set(['stackblitz.spec.ts']);

/** Name of the project that runs the external specs, when opted in. */
export const EXTERNAL_PROJECT = 'external';

/** Whether the external specs were opted in for this run. */
export const RUN_EXTERNAL = Boolean(process.env.RUN_EXTERNAL);

/**
 * Throws unless the project's browser isolation matches the test: an
 * isolated browser for every test, except the baseline tests that keep
 * the network (`keepsNetwork`), which must run in the unisolated baseline
 * project. Catches a project that drops the isolating launch options and
 * a baseline test that would be compared against its screenshot isolated.
 *
 * @param launchOptions - The project's resolved launch options.
 * @param project - The project's name, for the message.
 * @param keepsNetwork - Whether this test keeps third-party requests.
 */
export function assertProjectIsolation(
  launchOptions: LaunchOptionsWithArgs | undefined,
  project: string,
  keepsNetwork = false
): void {
  if (isIsolatingLaunch(launchOptions) !== keepsNetwork) return;
  throw new Error(
    `project ${project} ${keepsNetwork ? 'isolates' : 'does not isolate'} the browser, ` +
      `but this test ${keepsNetwork ? 'keeps' : 'must not reach'} third-party hosts (#1516)`
  );
}
