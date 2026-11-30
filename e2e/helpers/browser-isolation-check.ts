import { isIsolatingLaunch } from './isolated-browser';
import { drift } from './launch-guard';
import { isUnisolatedProject, type RunningTest, unisolatedException } from './unisolated-projects';

/**
 * Checks the browser a test really runs in (#1516), as the isolating
 * fixtures' second line behind `launch-guard.ts`. Reads the launch options
 * the Playwright client recorded for that browser (`Browser._options`: the
 * merged defaults and caller options sent to the browser server, after the
 * guard ran), so what is judged is how this browser was launched, not a
 * fixture or config value. Chromium's own command line
 * (`Browser.getBrowserCommandLine`) is not available: the headless shell
 * runs without `--enable-automation`.
 */

const verdicts = new WeakMap<object, Promise<boolean>>();

/**
 * Narrows a value to a non-null object.
 *
 * @param value - Any value.
 * @returns True for an object.
 */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * The launch options Playwright recorded for a browser.
 *
 * @param browser - A launched browser.
 * @returns Its arguments and proxy.
 */
function launchOptionsOf(browser: object): { args: string[]; proxy: unknown } {
  const options: unknown = Reflect.get(browser, '_options');
  const args: unknown = isObject(options) ? (options.args ?? []) : undefined;
  if (!isObject(options) || !Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) {
    throw drift('Browser._options (the launch options of a browser) is missing or has another shape');
  }
  return { args, proxy: options.proxy };
}

/**
 * Whether the browser process runs isolated. Cached per browser.
 *
 * @param browser - A Chromium browser.
 * @returns True when its command line isolates it.
 */
export function browserIsIsolated(browser: object): Promise<boolean> {
  let verdict = verdicts.get(browser);
  if (verdict === undefined) {
    verdict = Promise.resolve().then(() => isIsolatingLaunch(launchOptionsOf(browser)));
    verdicts.set(browser, verdict);
  }
  return verdict;
}

/**
 * Throws when a worker's browser is unisolated outside an approved project.
 *
 * @param browser - The worker's browser.
 * @param project - The worker's project name.
 * @param configFile - The run's config file.
 */
export async function assertWorkerIsolation(
  browser: object,
  project: string,
  configFile: string | undefined
): Promise<void> {
  if (await browserIsIsolated(browser)) return;
  if (isUnisolatedProject(project, configFile)) return;
  throw new Error(
    `project ${project} runs an unisolated browser; only the approved projects in ` +
      'e2e/helpers/unisolated-projects.ts may (#1516)'
  );
}

/**
 * Throws when a test's browser does not match its exception: every test
 * runs isolated, except the approved ones, which must not (a baseline test
 * compared isolated would fail against its macOS screenshot).
 *
 * @param browser - The test's browser.
 * @param running - The running test.
 */
export async function assertTestIsolation(browser: object, running: RunningTest): Promise<void> {
  const isolated = await browserIsIsolated(browser);
  const exception = unisolatedException(running);
  if (isolated === (exception === undefined)) return;
  throw new Error(
    exception === undefined
      ? `${running.file} runs in an unisolated browser without an exception (#1516)`
      : `${running.file} has the ${exception} exception but its browser is isolated (#1516)`
  );
}
