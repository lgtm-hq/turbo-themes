import {
  type Around,
  currentInfo,
  drift,
  exempt,
  isObject,
  isStringArray,
  patchPrototypeOf,
  refusal,
  setRuntime,
  withDefaults,
  wrap,
} from './guard-core';
import { checkOptions } from './option-classes';
import { hasProxySwitch, isolatingArgs } from './isolated-browser';
import { guardApiRequest, guardRequestContext } from './request-guard';

/**
 * Enforces third-party isolation for browsers (#1516), whatever a spec does:
 *
 * - every launch (`launch`, `launchPersistentContext`, `launchServer`) gets
 *   the isolating arguments last, after every resolver, proxy and WebRTC
 *   IP-handling switch the caller passed is dropped;
 * - refused at once: Firefox, WebKit, Electron, Android, remote browsers
 *   (`connect`, `connectOverCDP`), launching outside a test, a `--proxy*`
 *   switch, a CDP `Target.createBrowserContext` with a proxy, any new
 *   context or CDP session on an unisolated browser for a test or hook
 *   without an exception, and any launch, persistent-context or context
 *   option that can change where traffic goes or is not classified
 *   (`option-classes.ts`), judged after Playwright merged the project and
 *   `test.use` defaults in;
 * - Node-side requests are guarded by `request-guard.ts`.
 *
 * Only a test with an exception (`unisolated-projects.ts`, decided from
 * identity snapshots the isolating fixtures took before any spec code ran)
 * is let through. When Playwright's client classes differ from what this
 * module expects, it throws with the Playwright version instead of
 * silently not isolating. Names no browser-automation package.
 */

/** The exports of the Playwright test package the guard patches. */
export interface PlaywrightExports {
  readonly chromium: object;
  readonly firefox: object;
  readonly webkit: object;
  readonly _electron: object;
  readonly _android: object;
  readonly request: object;
  readonly test: { readonly info: () => object };
}

/** Browsers and persistent contexts launched without isolation, for an exception. */
const unisolated = new WeakSet<object>();

/**
 * The launch options Playwright merges into every launch of this worker.
 *
 * @param browserType - A browser type.
 * @returns Its default launch options.
 */
function defaultLaunchOptions(browserType: object): Record<string | symbol, unknown> {
  const playwright = Reflect.get(browserType, '_playwright');
  const defaults: unknown = isObject(playwright) ? playwright._defaultLaunchOptions : undefined;
  if (!isObject(defaults)) throw drift('BrowserType._playwright._defaultLaunchOptions is missing');
  if (defaults.args !== undefined && !isStringArray(defaults.args)) {
    throw drift('BrowserType._playwright._defaultLaunchOptions.args is not a string array');
  }
  return defaults;
}

/**
 * Calls a method of the browser type.
 *
 * @param browserType - A browser type.
 * @param method - `name` or `executablePath`.
 * @returns What it returned.
 */
function ask(browserType: object, method: string): unknown {
  const fn: unknown = Reflect.get(browserType, method);
  if (typeof fn !== 'function') throw drift(`BrowserType.${method}() is missing`);
  return Reflect.apply(fn, browserType, []);
}

/**
 * Launch options that isolate the browser, or a refusal. The caller's
 * options are judged together with the project's and `test.use` defaults
 * Playwright merges in.
 *
 * @param browserType - The browser type being launched.
 * @param options - Options the caller passed.
 * @param where - Method name, for messages.
 * @returns Options to pass on, or the caller's for an exception.
 */
async function launchOptionsFor(browserType: object, options: unknown, where: string): Promise<unknown> {
  if (currentInfo() === undefined) throw refusal(`${where} outside a running test`);
  // Checked in every project, so drift is loud even where isolation is off.
  const defaults = defaultLaunchOptions(browserType);
  if (exempt()) return options;
  const name = ask(browserType, 'name');
  if (name !== 'chromium') throw refusal(`${String(name)}.${where}`);
  const own = isObject(options) ? options : {};
  // A persistent context also takes the context defaults of `test.use`.
  const merged =
    where === 'launchPersistentContext'
      ? await withDefaults(browserType, 'runBeforeCreateBrowserContext', { ...defaults, ...own })
      : { ...defaults, ...own };
  const executablePath = ask(browserType, 'executablePath');
  checkOptions(merged, where, { executablePath: typeof executablePath === 'string' ? executablePath : undefined });
  const args = merged.args ?? [];
  if (!isStringArray(args)) throw refusal(`${where} with args that are not strings`);
  if (hasProxySwitch(args)) throw refusal(`${where} with a --proxy switch`);
  // Explicit undefined, so the defaults Playwright merges in cannot bring them back.
  return { ...own, args: isolatingArgs(args), ignoreDefaultArgs: undefined, executablePath: undefined };
}

/**
 * Refuses using an unisolated browser or context from a test or hook
 * without an exception (another test or a hook in the same worker).
 *
 * @param target - Browser or persistent context.
 * @param where - Method name, for the message.
 */
function checkNotBorrowed(target: object, where: string): void {
  if (unisolated.has(target) && !exempt()) {
    throw refusal(`${where} on an unisolated browser from a test or hook without an exception`);
  }
}

/**
 * Patches `CDPSession` so CDP cannot create a proxied browser context.
 *
 * @param session - A CDP session.
 */
function guardCdpSession(session: unknown): void {
  patchPrototypeOf(session, 'CDPSession', (proto) => {
    wrap(proto, 'send', async (_self, args, original) => {
      const [method, params] = args;
      const proxied = isObject(params) && params.proxyServer !== undefined;
      if (method === 'Target.createBrowserContext' && proxied && !exempt()) {
        throw refusal('Target.createBrowserContext with a proxy');
      }
      return original(...args);
    });
  });
}

/** Wraps a method that returns a CDP session, guarding the session. */
const cdpSession =
  (where: string): Around =>
  async (self, args, original) => {
    checkNotBorrowed(self, where);
    const session = await original(...args);
    guardCdpSession(session);
    return session;
  };

/**
 * Patches `BrowserContext`: CDP sessions, pages of an unisolated persistent
 * context, and its request context.
 *
 * @param context - A browser context.
 */
function guardContext(context: unknown): void {
  if (isObject(context)) guardRequestContext(context.request);
  patchPrototypeOf(context, 'BrowserContext', (proto) => {
    wrap(proto, 'newCDPSession', cdpSession('newCDPSession'));
    wrap(proto, 'newPage', async (self, args, original) => {
      checkNotBorrowed(self, 'newPage');
      return original(...args);
    });
  });
}

/**
 * Patches `Browser`: context options, borrowing, CDP sessions.
 *
 * @param browser - A browser.
 */
function guardBrowser(browser: unknown): void {
  patchPrototypeOf(browser, 'Browser', (proto) => {
    const newContext: Around = async (self, args, original) => {
      checkNotBorrowed(self, 'newContext');
      if (!exempt()) {
        checkOptions(await withDefaults(self, 'runBeforeCreateBrowserContext', args[0]), 'newContext');
      }
      const context = await original(...args);
      guardContext(context);
      return context;
    };
    wrap(proto, 'newContext', newContext);
    wrap(proto, '_newContextForReuse', newContext, true);
    wrap(proto, 'newBrowserCDPSession', cdpSession('newBrowserCDPSession'));
  });
}

/**
 * Launches, guards the result and remembers whether it is unisolated.
 *
 * @param where - Method name.
 * @param guard - Patches the result's class.
 * @returns The wrapper body.
 */
function launcher(where: string, guard: (result: unknown) => void): Around {
  return async (self, args, original) => {
    const at = where === 'launchPersistentContext' ? 1 : 0;
    const launchArgs = [...args];
    launchArgs[at] = await launchOptionsFor(self, args[at], where);
    const free = exempt();
    const result = await original(...launchArgs);
    guard(result);
    if (free && isObject(result)) unisolated.add(result);
    return result;
  };
}

/**
 * Patches `BrowserType`: launches and remote connections.
 *
 * @param browserType - `chromium`, `firefox` or `webkit`.
 */
function guardBrowserType(browserType: object): void {
  patchPrototypeOf(browserType, 'BrowserType', (proto) => {
    wrap(proto, 'launch', launcher('launch', guardBrowser));
    wrap(proto, 'launchServer', launcher('launchServer', () => undefined), true);
    wrap(proto, 'launchPersistentContext', launcher('launchPersistentContext', guardContext));
    for (const method of ['connect', 'connectOverCDP']) {
      wrap(proto, method, refuseUnlessExempt(`${method} (a remote browser)`));
    }
  });
}

/**
 * A wrapper body that refuses unless the running test has an exception.
 *
 * @param what - What is refused, for the message.
 * @returns The wrapper body.
 */
function refuseUnlessExempt(what: string): Around {
  return async (_self, args, original) => {
    if (exempt()) return original(...args);
    throw refusal(what);
  };
}

/**
 * Installs the guard once per process. The configs call this at load,
 * which Playwright does in the runner and in every worker.
 *
 * @param playwright - The Playwright test package's exports.
 * @param version - Installed Playwright version, for drift messages.
 */
export function enforceIsolatedLaunch(playwright: PlaywrightExports, version: string): void {
  const { test } = playwright;
  setRuntime({ currentTest: test.info.bind(test), version });
  for (const browserType of [playwright.chromium, playwright.firefox, playwright.webkit]) {
    guardBrowserType(browserType);
  }
  const others: readonly [string, object][] = [
    ['Electron', playwright._electron],
    ['Android', playwright._android],
  ];
  for (const [kind, other] of others) {
    patchPrototypeOf(other, kind, (proto) => {
      // Electron's `launch`; Android's `devices`, `connect`, `launchServer`.
      for (const method of ['launch', 'devices', 'connect', 'launchServer']) {
        wrap(proto, method, refuseUnlessExempt(`${method} of Electron or Android`), true);
      }
    });
  }
  guardApiRequest(playwright.request);
}
