import { hasProxySwitch, isLocalUrl, isolatingArgs } from './isolated-browser';
import { type RunningTest, unisolatedException } from './unisolated-projects';

/**
 * Enforces third-party isolation at every point where a test could reach
 * another host (#1516), whatever a spec does:
 *
 * - every browser launch (`launch`, `launchPersistentContext`,
 *   `launchServer`) gets the isolating arguments last, after every
 *   resolver and proxy switch the caller passed is dropped;
 * - Firefox, WebKit, Electron, Android, remote browsers (`connect`,
 *   `connectOverCDP`), a
 *   `proxy` option or `--proxy*` switch, a context `proxy`, a CDP
 *   `Target.createBrowserContext` with a proxy, and a non-local `baseURL`
 *   are refused at once;
 * - Node-side requests (`request` fixture, contexts from `request`,
 *   `page.request`, `context.request`, `route.fetch()`) to a non-local URL
 *   are refused before any connection, and redirects are followed here so
 *   each hop is checked.
 *
 * Only a test with an exception from `unisolated-projects.ts`, decided from
 * `test.info()` (project, config file, spec file, tag), is let through.
 * The configs call `enforceIsolatedLaunch` at load, which Playwright does
 * in the runner and in every worker. It patches Playwright's client
 * classes; when their shape differs from what this module expects, it
 * throws with the Playwright version instead of silently not isolating.
 *
 * This module names no browser-automation package, so the configs can
 * import it without loading Playwright's test runner.
 */

/** What the configs pass in. */
export interface GuardDependencies {
  /** `chromium`, `firefox`, `webkit` from the Playwright test package. */
  readonly browserTypes: readonly object[];
  /** `_electron` and `_android` from the Playwright test package. */
  readonly otherLaunchers: readonly object[];
  /** `request` (an `APIRequest`) from the Playwright test package. */
  readonly request: object;
  /** `() => test.info()`; throws outside a running test. */
  readonly currentTest: () => RunningTest;
  /** Installed Playwright version, for drift messages. */
  readonly version: string;
}

type Call = (...args: unknown[]) => Promise<unknown>;
type Around = (self: object, args: unknown[], original: Call) => Promise<unknown>;

let dependencies: GuardDependencies | undefined;

/**
 * Narrows a value to a plain object.
 *
 * @param value - Any value.
 * @returns True for a non-null object.
 */
function isObject(value: unknown): value is Record<string | symbol, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * The error for Playwright internals that changed shape.
 *
 * @param what - What is missing or different.
 * @returns An error naming the Playwright version.
 */
export function drift(what: string): Error {
  return new Error(
    `Playwright ${dependencies?.version ?? '(unknown version)'}: ${what}. Third-party isolation ` +
      '(#1516) depends on it; update e2e/helpers/launch-guard.ts for this Playwright version.'
  );
}

/**
 * The error for something isolation does not allow.
 *
 * @param what - What was refused.
 * @returns An error that says why.
 */
function refusal(what: string): Error {
  return new Error(`${what}: refused, it cannot be isolated from third-party hosts (#1516)`);
}

/**
 * The running test, or undefined outside one.
 *
 * @returns Who is running.
 */
function runningTest(): RunningTest | undefined {
  if (dependencies === undefined) throw drift('the isolation guard was not set up');
  try {
    return dependencies.currentTest();
  } catch (err: unknown) {
    // test.info() throws outside a running test; that is an answer here.
    if (err instanceof Error) return undefined;
    throw err;
  }
}

/**
 * Whether the running test has an approved exception.
 *
 * @returns True when isolation is not enforced for this call.
 */
function exempt(): boolean {
  const test = runningTest();
  return test !== undefined && unisolatedException(test) !== undefined;
}

/**
 * Replaces a method on a prototype with `around`, once per prototype.
 *
 * @param proto - Prototype to patch.
 * @param name - Method name.
 * @param around - New body; receives the original bound to `this`.
 * @param optional - Skip silently when the method does not exist.
 */
function wrap(proto: Record<string | symbol, unknown>, name: string, around: Around, optional = false): void {
  const original = proto[name];
  if (typeof original !== 'function') {
    if (optional) return;
    throw drift(`${name}() is missing`);
  }
  proto[name] = async function (this: object, ...args: unknown[]): Promise<unknown> {
    return around(this, args, (...callArgs) => Reflect.apply(original, this, callArgs));
  };
}

/**
 * Patches the prototype of an instance once, marking it so a second copy
 * of this module does not patch it again.
 *
 * @param instance - An instance of the class to patch.
 * @param kind - Class name, for the mark and messages.
 * @param patch - Applies the wrappers.
 */
function patchPrototypeOf(
  instance: unknown,
  kind: string,
  patch: (proto: Record<string | symbol, unknown>) => void
): void {
  const proto: unknown = isObject(instance) ? Object.getPrototypeOf(instance) : undefined;
  if (!isObject(proto)) throw drift(`${kind} has no prototype`);
  const mark = Symbol.for(`turbo-themes.isolation.${kind}`);
  if (proto[mark] === true) return;
  patch(proto);
  Object.defineProperty(proto, mark, { value: true });
}

/**
 * The launch options Playwright merges into every launch of this worker.
 *
 * @param browserType - A browser type.
 * @returns Its default launch options.
 */
function defaultLaunchOptions(browserType: object): { args?: string[]; proxy?: unknown } {
  const playwright = Reflect.get(browserType, '_playwright');
  const defaults: unknown = isObject(playwright) ? playwright._defaultLaunchOptions : undefined;
  if (!isObject(defaults)) {
    throw drift('BrowserType._playwright._defaultLaunchOptions is missing');
  }
  const args = defaults.args;
  if (args !== undefined && !isStringArray(args)) {
    throw drift('BrowserType._playwright._defaultLaunchOptions.args is not a string array');
  }
  return { args, proxy: defaults.proxy };
}

/**
 * Narrows a value to an array of strings.
 *
 * @param value - Any value.
 * @returns True for a string array.
 */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/**
 * Refuses context options that leave the machine.
 *
 * @param options - Context (or persistent-context) options.
 * @param where - Method name, for the message.
 */
function checkContextOptions(options: unknown, where: string): void {
  if (!isObject(options)) return;
  if (options.proxy !== undefined) throw refusal(`${where} with a proxy`);
  if (options.baseURL !== undefined && !isLocalUrl(String(options.baseURL))) {
    throw refusal(`${where} with baseURL ${String(options.baseURL)}`);
  }
}

/**
 * Launch options that isolate the browser, or a refusal.
 *
 * @param browserType - The browser type being launched.
 * @param options - Options the caller passed.
 * @param where - Method name, for messages.
 * @returns Options to pass on.
 */
function launchOptionsFor(browserType: object, options: unknown, where: string): unknown {
  const test = runningTest();
  if (test === undefined) throw refusal(`${where} outside a running test`);
  // Checked in every project, so drift is loud even where isolation is off.
  const defaults = defaultLaunchOptions(browserType);
  if (unisolatedException(test) !== undefined) return options;
  const name: unknown = Reflect.apply(Reflect.get(browserType, 'name'), browserType, []);
  if (name !== 'chromium') throw refusal(`${String(name)}.${where}`);
  const own = isObject(options) ? options : {};
  if ((own.proxy ?? defaults.proxy) !== undefined) throw refusal(`${where} with a proxy`);
  checkContextOptions(own, where);
  const args = own.args === undefined ? (defaults.args ?? []) : own.args;
  if (!isStringArray(args)) throw refusal(`${where} with args that are not strings`);
  if (hasProxySwitch(args)) throw refusal(`${where} with a --proxy switch`);
  return { ...own, args: isolatingArgs(args) };
}

/**
 * The URL a request-context fetch is for.
 *
 * @param options - `_innerFetch` options.
 * @returns The URL as given (possibly relative).
 */
function fetchUrl(options: Record<string | symbol, unknown>): string {
  if (typeof options.url === 'string') return options.url;
  const request = options.request;
  const url: unknown = isObject(request) ? Reflect.apply(Reflect.get(request, 'url'), request, []) : undefined;
  if (typeof url !== 'string') throw drift('a request-context fetch without a URL');
  return url;
}

/** The parts of an API response the redirect loop reads. */
interface ResponseLike {
  status: () => number;
  headers: () => Record<string, string>;
  url: () => string;
  dispose: () => Promise<void>;
}

/**
 * Narrows a fetch result to an API response.
 *
 * @param value - What `_innerFetch` returned.
 * @returns True for an API response.
 */
function isResponseLike(value: unknown): value is ResponseLike {
  return (
    isObject(value) &&
    ['status', 'headers', 'url', 'dispose'].every((key) => typeof value[key] === 'function')
  );
}

/**
 * Fetches with redirects followed here, so every hop is checked.
 *
 * @param options - `_innerFetch` options.
 * @param original - The original `_innerFetch`.
 * @returns The final response.
 */
async function guardedFetch(options: unknown, original: Call): Promise<unknown> {
  const first = isObject(options) ? options : {};
  const url = fetchUrl(first);
  if (!isLocalUrl(url)) throw refusal(`request to ${url}`);
  const budget = typeof first.maxRedirects === 'number' ? first.maxRedirects : 20;
  if (budget === 0) return original(first);
  let current: Record<string | symbol, unknown> = { ...first, maxRedirects: 0 };
  for (let hop = 0; ; hop += 1) {
    const response = await original(current);
    if (!isResponseLike(response)) throw drift('APIRequestContext._innerFetch returned no response');
    const location = response.headers().location;
    if (![301, 302, 303, 307, 308].includes(response.status()) || location === undefined) {
      return response;
    }
    if (hop >= budget) throw new Error('Max redirect count exceeded');
    const next = new URL(location, response.url()).href;
    if (!isLocalUrl(next)) throw refusal(`redirect from ${response.url()} to ${next}`);
    const status = response.status();
    await response.dispose();
    const method = String(current.method ?? 'GET').toUpperCase();
    const toGet = (status === 303 && method !== 'HEAD') || ([301, 302].includes(status) && method === 'POST');
    current = toGet
      ? { ...current, url: next, params: undefined, method: 'GET', data: undefined, form: undefined, multipart: undefined }
      : { ...current, url: next, params: undefined };
  }
}

/** Patches `APIRequestContext` (the class of every request context). */
function guardRequestContext(requestContext: unknown): void {
  patchPrototypeOf(requestContext, 'APIRequestContext', (proto) => {
    wrap(proto, '_innerFetch', async (_self, [options], original) =>
      exempt() ? original(options) : guardedFetch(options, original)
    );
  });
}

/** Patches `CDPSession` so CDP cannot create a proxied browser context. */
function guardCdpSession(session: unknown): void {
  patchPrototypeOf(session, 'CDPSession', (proto) => {
    wrap(proto, 'send', async (_self, args, original) => {
      const [method, params] = args;
      if (!exempt() && method === 'Target.createBrowserContext' && isObject(params) && params.proxyServer !== undefined) {
        throw refusal('Target.createBrowserContext with a proxy');
      }
      return original(...args);
    });
  });
}

/** Patches `BrowserContext` and its request context. */
function guardContext(context: unknown): void {
  if (isObject(context)) guardRequestContext(context.request);
  patchPrototypeOf(context, 'BrowserContext', (proto) => {
    wrap(proto, 'newCDPSession', async (_self, args, original) => {
      const session = await original(...args);
      guardCdpSession(session);
      return session;
    });
  });
}

/** Patches `Browser`: context options and CDP sessions. */
function guardBrowser(browser: unknown): void {
  patchPrototypeOf(browser, 'Browser', (proto) => {
    const newContext: Around = async (_self, args, original) => {
      if (!exempt()) checkContextOptions(args[0], 'newContext');
      const context = await original(...args);
      guardContext(context);
      return context;
    };
    wrap(proto, 'newContext', newContext);
    wrap(proto, '_newContextForReuse', newContext, true);
    wrap(proto, 'newBrowserCDPSession', async (_self, args, original) => {
      const session = await original(...args);
      guardCdpSession(session);
      return session;
    });
  });
}

/** Patches `BrowserType`: launches and remote connections. */
function guardBrowserType(browserType: object): void {
  patchPrototypeOf(browserType, 'BrowserType', (proto) => {
    wrap(proto, 'launch', async (self, [options], original) => {
      const browser = await original(launchOptionsFor(self, options, 'launch'));
      guardBrowser(browser);
      return browser;
    });
    wrap(proto, 'launchServer', async (self, [options], original) =>
      original(launchOptionsFor(self, options, 'launchServer'))
    , true);
    wrap(proto, 'launchPersistentContext', async (self, [dir, options], original) => {
      const context = await original(dir, launchOptionsFor(self, options, 'launchPersistentContext'));
      guardContext(context);
      return context;
    });
    for (const method of ['connect', 'connectOverCDP']) {
      wrap(proto, method, async (_self, args, original) => {
        if (exempt()) return original(...args);
        throw refusal(`${method} (a remote browser)`);
      });
    }
  });
}

/**
 * Installs the guard. Idempotent: prototypes are marked once patched.
 *
 * @param guard - What the configs pass in.
 */
export function enforceIsolatedLaunch(guard: GuardDependencies): void {
  dependencies ??= guard;
  for (const browserType of guard.browserTypes) guardBrowserType(browserType);
  for (const launcher of guard.otherLaunchers) {
    patchPrototypeOf(launcher, 'OtherLauncher', (proto) => {
      // Electron's `launch`; Android's `devices`, `connect`, `launchServer`.
      for (const method of ['launch', 'devices', 'connect', 'launchServer']) {
        wrap(
          proto,
          method,
          async (_self, args, original) => {
            if (exempt()) return original(...args);
            throw refusal(`${method} of Electron or Android`);
          },
          true
        );
      }
    });
  }
  patchPrototypeOf(guard.request, 'APIRequest', (proto) => {
    wrap(proto, 'newContext', async (_self, args, original) => {
      if (!exempt()) checkContextOptions(args[0], 'request.newContext');
      const requestContext = await original(...args);
      guardRequestContext(requestContext);
      return requestContext;
    });
  });
}
