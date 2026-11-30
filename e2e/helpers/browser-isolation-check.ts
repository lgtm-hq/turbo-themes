import { drift } from './guard-core';
import { isIsolatingLaunch } from './isolated-browser';
import { exceptionOf } from './unisolated-projects';

/**
 * Checks the browser a test really runs in (#1516), as the isolating
 * fixtures' second line behind `launch-guard.ts`. Reads the launch options
 * the Playwright client recorded for that browser (`Browser._options`: the
 * merged defaults and caller options sent to the browser server, after the
 * guard ran), so what is judged is how this browser was launched, not a
 * fixture or config value. `ignoreDefaultArgs` and a foreign
 * `executablePath` are not isolated either: they change the real browser
 * without changing the recorded arguments. Chromium's own command line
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
 * Whether the launch options Playwright recorded for a browser isolate it.
 *
 * @param browser - A launched browser.
 * @returns True for an isolated launch.
 */
function launchedIsolated(browser: object): boolean {
  const options: unknown = Reflect.get(browser, '_options');
  const args: unknown = isObject(options) ? (options.args ?? []) : undefined;
  if (!isObject(options) || !Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) {
    throw drift('Browser._options (the launch options of a browser) is missing or has another shape');
  }
  const ignored = options.ignoreDefaultArgs;
  return (
    isIsolatingLaunch({ args, proxy: options.proxy }) &&
    (ignored === undefined || ignored === false) &&
    options.executablePath === undefined
  );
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
    verdict = Promise.resolve().then(() => launchedIsolated(browser));
    verdicts.set(browser, verdict);
  }
  return verdict;
}

/**
 * Throws when a test's browser does not match its exception: every test
 * runs isolated, except the approved ones, which must not (a baseline test
 * compared isolated would fail against its macOS screenshot).
 *
 * @param browser - The test's browser.
 * @param info - The running test's `TestInfo` (its recorded identity is used).
 */
export async function assertTestIsolation(browser: object, info: object & { file: string }): Promise<void> {
  const isolated = await browserIsIsolated(browser);
  const exception = exceptionOf(info);
  if (isolated === (exception === undefined)) return;
  throw new Error(
    exception === undefined
      ? `${info.file} runs in an unisolated browser without an exception (#1516)`
      : `${info.file} has the ${exception} exception but its browser is isolated (#1516)`
  );
}
