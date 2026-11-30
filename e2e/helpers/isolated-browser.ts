/**
 * Browser-level third-party isolation (#1516).
 *
 * The Playwright configs launch Chromium with host-resolver rules that make
 * every host name and IP address fail to resolve except the test server's
 * loopback names. Every context and page in that browser then fails a
 * third-party request at once with `net::ERR_NAME_NOT_RESOLVED`, whoever
 * created it, and nothing can hang on a host that CI blocks but does not
 * refuse (#1478). The isolating fixtures' request abort stays as a second
 * line and still fails a test that receives a third-party response.
 *
 * `--host-resolver-rules` is a Chromium switch. Firefox and WebKit ignore
 * it, so `enforceIsolatedLaunch` refuses to launch them in an isolated
 * project: restoring Firefox or WebKit (#1341) needs its own launch-level
 * block first. The projects allowed to launch unisolated are in
 * `unisolated-projects.ts`.
 *
 * This module names no browser-automation package, so the configs can
 * import it without loading Playwright's test runner.
 */

/** Host names the test server is reached on; the only names that resolve. */
export const TEST_SERVER_HOSTS: readonly string[] = ['localhost', '127.0.0.1'];

/** Chromium switch that carries the resolver rules. */
export const RESOLVER_RULES_SWITCH = '--host-resolver-rules=';

/** Rules that make every host except the test server fail to resolve. */
export const ISOLATING_RESOLVER_RULES = [
  'MAP * ~NOTFOUND',
  ...TEST_SERVER_HOSTS.map((host) => `EXCLUDE ${host}`),
].join(', ');

/** A host a test maps to a local port, for example to make it hang. */
export interface LoopbackMapping {
  readonly host: string;
  readonly port: number;
}

/** The subset of Playwright's launch options this module touches. */
export interface LaunchOptionsWithArgs {
  args?: string[];
}

/**
 * Returns launch options whose browser can resolve only the test server.
 *
 * Chromium honours only the last `--host-resolver-rules` switch, so any
 * earlier one is dropped rather than merged: a caller cannot widen what
 * resolves. A test that needs a host to reach a local server (the font-host
 * blackhole) passes it as a loopback mapping, which is placed ahead of the
 * catch-all.
 *
 * @param options - Launch options to extend (left unchanged).
 * @param mappings - Hosts to send to a port on 127.0.0.1.
 * @returns A copy of the options with the isolating switch.
 */
export function isolatedLaunchOptions<T extends LaunchOptionsWithArgs>(
  options?: T,
  mappings: readonly LoopbackMapping[] = []
): Omit<T, 'args'> & { args: string[] } {
  for (const { host, port } of mappings) {
    if (!/^[\w.-]+$/.test(host) || !Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`invalid loopback mapping ${host} -> ${port}`);
    }
  }
  const rules = [
    ...mappings.map(({ host, port }) => `MAP ${host} 127.0.0.1:${port}`),
    ISOLATING_RESOLVER_RULES,
  ].join(', ');
  const args = (options?.args ?? []).filter((arg) => !arg.startsWith(RESOLVER_RULES_SWITCH));
  return { ...options, args: [...args, `${RESOLVER_RULES_SWITCH}${rules}`] };
}

/**
 * Whether launch options isolate the browser: their last resolver switch
 * ends with the isolating rules, so nothing but loopback mappings precede
 * the catch-all.
 *
 * @param options - Launch options, as a project resolves them.
 * @returns True when the browser launched with them is isolated.
 */
export function isIsolatingLaunch(options: LaunchOptionsWithArgs | undefined): boolean {
  const last = (options?.args ?? []).filter((arg) => arg.startsWith(RESOLVER_RULES_SWITCH)).pop();
  if (last === undefined) return false;
  const rules = last.slice(RESOLVER_RULES_SWITCH.length).split(',').map((rule) => rule.trim());
  const tail = ISOLATING_RESOLVER_RULES.split(',').map((rule) => rule.trim());
  const head = rules.slice(0, rules.length - tail.length);
  return (
    rules.slice(-tail.length).join(',') === tail.join(',') &&
    head.every((rule) => /^MAP [\w.-]+ 127\.0\.0\.1:\d+$/.test(rule))
  );
}

/** Launch options as `BrowserType` methods receive them. */
interface AnyLaunchOptions extends LaunchOptionsWithArgs {
  proxy?: unknown;
  [key: string]: unknown;
}

/** The parts of a Playwright `BrowserType` instance this module patches. */
interface PatchableBrowserType {
  name: () => string;
  _playwright?: { _defaultLaunchOptions?: AnyLaunchOptions };
  launch: (options?: AnyLaunchOptions) => Promise<unknown>;
  launchPersistentContext: (userDataDir: string, options?: AnyLaunchOptions) => Promise<unknown>;
  launchServer?: (options?: AnyLaunchOptions) => Promise<unknown>;
  connect: (...args: unknown[]) => Promise<unknown>;
  connectOverCDP: (...args: unknown[]) => Promise<unknown>;
}

/** Marks a patched prototype; Symbol.for, so a second copy of this module sees it. */
const PATCHED = Symbol.for('turbo-themes.isolatedLaunch');

/**
 * Whether this worker runs an unisolated project: Playwright set the
 * worker's default launch options from a project that does not isolate.
 * Only the baseline project and the opt-in external project may do that
 * (the config test in `third-party-isolation.spec.ts` checks it).
 *
 * @param browserType - The browser type being launched.
 * @returns True when an unisolated launch is allowed.
 */
function inUnisolatedWorker(browserType: PatchableBrowserType): boolean {
  const defaults = browserType._playwright?._defaultLaunchOptions;
  return defaults !== undefined && !isIsolatingLaunch(defaults);
}

/**
 * Returns the options a launch must use to stay isolated, or throws.
 *
 * @param browserType - The browser type being launched.
 * @param options - Options the caller passed.
 * @returns Options to pass on.
 */
function enforce(browserType: PatchableBrowserType, options: AnyLaunchOptions = {}): AnyLaunchOptions {
  const name = browserType.name();
  if (name !== 'chromium') {
    throw new Error(
      `${name} cannot be isolated from third-party hosts at launch (#1516); isolated suites run Chromium only`
    );
  }
  if (options.proxy !== undefined) {
    throw new Error('a proxy bypasses the isolating host-resolver rules (#1516)');
  }
  const merged = { ...browserType._playwright?._defaultLaunchOptions, ...options };
  return isIsolatingLaunch(merged) ? options : isolatedLaunchOptions(merged);
}

/**
 * Makes every browser launched in this process isolated, however it is
 * launched (#1516).
 *
 * Playwright's own `browser` fixture launches with the project's
 * `launchOptions`, which the configs set with `isolatedLaunchOptions`. A
 * spec can still launch a browser itself (its own `args` to `launch`,
 * `launchPersistentContext`, a package name built at runtime). The configs
 * call this at load, which Playwright does in the runner and in every
 * worker, so those launches get the isolating switch too; Firefox, WebKit,
 * proxies and remote browsers (`connect`, `connectOverCDP`) are refused,
 * because the switch cannot isolate them. Only workers of the baseline
 * project and of the opt-in external project (`unisolated-projects.ts`)
 * launch unisolated.
 *
 * @param browserTypes - Browser types from the Playwright test package; they share
 *   one prototype, which is patched once.
 */
export function enforceIsolatedLaunch(browserTypes: readonly object[]): void {
  for (const browserType of browserTypes) {
    // getPrototypeOf returns any; the annotation states what is patched.
    const proto: PatchableBrowserType = Object.getPrototypeOf(browserType);
    if (Reflect.get(proto, PATCHED) === true) continue;
    const { launch, launchPersistentContext, launchServer, connect, connectOverCDP } = proto;
    // Async, so a refusal rejects the returned promise like any launch error.
    proto.launch = async function (this: PatchableBrowserType, options?: AnyLaunchOptions) {
      if (inUnisolatedWorker(this)) return launch.call(this, options);
      return launch.call(this, enforce(this, options));
    };
    proto.launchPersistentContext = async function (
      this: PatchableBrowserType,
      userDataDir: string,
      options?: AnyLaunchOptions
    ) {
      if (inUnisolatedWorker(this)) return launchPersistentContext.call(this, userDataDir, options);
      return launchPersistentContext.call(this, userDataDir, enforce(this, options));
    };
    if (launchServer) {
      proto.launchServer = async function (this: PatchableBrowserType, options?: AnyLaunchOptions) {
        if (inUnisolatedWorker(this)) return launchServer.call(this, options);
        return launchServer.call(this, enforce(this, options));
      };
    }
    for (const method of ['connect', 'connectOverCDP'] as const) {
      const original = method === 'connect' ? connect : connectOverCDP;
      proto[method] = async function (this: PatchableBrowserType, ...args: unknown[]) {
        if (inUnisolatedWorker(this)) return original.apply(this, args);
        throw new Error(`${method}: a remote browser cannot be isolated from third-party hosts (#1516)`);
      };
    }
    Object.defineProperty(proto, PATCHED, { value: true });
  }
}
