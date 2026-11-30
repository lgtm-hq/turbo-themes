/**
 * Browser-level third-party isolation rules (#1516).
 *
 * The Playwright configs launch Chromium with host-resolver rules that make
 * every host name and IP address fail to resolve except the test server's
 * loopback names, with `--no-proxy-server`, so nothing reaches another
 * host through a proxy either, and with a WebRTC IP-handling policy that
 * sends no UDP outside a proxy (with no proxy: none), because WebRTC
 * contacts STUN and TURN servers by IP address without the resolver. Every context and page in that browser then
 * fails a third-party request at once with `net::ERR_NAME_NOT_RESOLVED`,
 * whoever created it, and nothing can hang on a host that CI blocks but
 * does not refuse (#1478). `launch-guard.ts` applies these rules to every
 * launch; the isolating fixtures' request abort stays as a second line.
 *
 * `--host-resolver-rules` is a Chromium switch. Firefox and WebKit ignore
 * it, so `launch-guard.ts` refuses them in isolated projects: restoring
 * Firefox or WebKit (#1341) needs its own launch-level block first.
 *
 * This module names no browser-automation package, so the configs can
 * import it without loading Playwright's test runner.
 */

/** Host names the test server is reached on; the only names that resolve. */
export const TEST_SERVER_HOSTS: readonly string[] = ['localhost', '127.0.0.1'];

/** Rules that make every host except the test server fail to resolve. */
export const ISOLATING_RESOLVER_RULES = [
  'MAP * ~NOTFOUND',
  ...TEST_SERVER_HOSTS.map((host) => `EXCLUDE ${host}`),
].join(', ');

const RESOLVER_SWITCH = 'host-resolver-rules';
const NO_PROXY_SWITCH = 'no-proxy-server';
const WEBRTC_SWITCH = 'force-webrtc-ip-handling-policy';
const WEBRTC_POLICY = 'disable_non_proxied_udp';

/** A host a test maps to a local port, for example to make it hang. */
export interface LoopbackMapping {
  readonly host: string;
  readonly port: number;
}

/** The subset of Playwright's launch options this module reads. */
export interface LaunchOptionsWithArgs {
  args?: string[];
  proxy?: unknown;
}

/** A command-line switch, as Chromium reads it. */
interface Switch {
  readonly name: string;
  readonly value: string | undefined;
}

/**
 * Parses an argument the way Chromium does: `--name`, `-name` (and `/name`
 * on Windows) are the same switch, names are case-insensitive on Windows,
 * and the value follows `=`. Anything else is not a switch.
 *
 * @param arg - One command-line argument.
 * @returns The switch, or undefined.
 */
export function parseSwitch(arg: string): Switch | undefined {
  const match = /^(?:--|-|\/)([a-z0-9][\w-]*)(?:=([\s\S]*))?$/i.exec(arg);
  if (!match?.[1]) return undefined;
  return { name: match[1].toLowerCase(), value: match[2] };
}

/**
 * Whether a switch configures a proxy (`--proxy-server`, `--proxy-pac-url`,
 * `--proxy-auto-detect`, `--proxy-bypass-list`, `--winhttp-proxy-resolver`
 * and any other `--proxy*` switch). `--no-proxy-server` is the opposite.
 *
 * @param name - Switch name, lower case.
 * @returns True for a proxy switch.
 */
function isProxySwitch(name: string): boolean {
  return name.startsWith('proxy') || name === 'winhttp-proxy-resolver';
}

/**
 * Whether arguments configure a proxy in any form.
 *
 * @param args - Command-line arguments.
 * @returns True when any argument is a proxy switch.
 */
export function hasProxySwitch(args: readonly string[]): boolean {
  return args.some((arg) => {
    const parsed = parseSwitch(arg);
    return parsed !== undefined && isProxySwitch(parsed.name);
  });
}

/**
 * The resolver rules Chromium will use: the value of the last
 * `host-resolver-rules` switch in any of its spellings.
 *
 * @param args - Command-line arguments.
 * @returns The effective rules, or undefined when there are none.
 */
function effectiveResolverRules(args: readonly string[]): string | undefined {
  return args
    .map(parseSwitch)
    .filter((parsed) => parsed?.name === RESOLVER_SWITCH)
    .pop()?.value;
}

/**
 * Whether resolver rules isolate: the isolating catch-all, preceded only by
 * mappings of single host names to a port on 127.0.0.1.
 *
 * @param rules - A `host-resolver-rules` value.
 * @returns True when the rules resolve nothing but loopback.
 */
function isIsolatingRules(rules: string | undefined): rules is string {
  if (rules === undefined) return false;
  const parts = rules.split(',').map((rule) => rule.trim());
  const tail = ISOLATING_RESOLVER_RULES.split(',').map((rule) => rule.trim());
  const head = parts.slice(0, parts.length - tail.length);
  return (
    parts.length >= tail.length &&
    parts.slice(-tail.length).join(',') === tail.join(',') &&
    head.every((rule) => /^MAP [\w.-]+ 127\.0\.0\.1:\d+$/.test(rule))
  );
}

/**
 * Whether Chromium started with these arguments is isolated: its effective
 * resolver rules isolate, it is told to use no proxy, no argument
 * configures one, and its effective WebRTC policy sends no unproxied UDP.
 *
 * @param args - Command-line arguments.
 * @returns True for an isolated browser.
 */
export function isIsolatingArgs(args: readonly string[]): boolean {
  const webrtc = args
    .map(parseSwitch)
    .filter((parsed) => parsed?.name === WEBRTC_SWITCH)
    .pop()?.value;
  return (
    isIsolatingRules(effectiveResolverRules(args)) &&
    args.some((arg) => parseSwitch(arg)?.name === NO_PROXY_SWITCH) &&
    !hasProxySwitch(args) &&
    webrtc === WEBRTC_POLICY
  );
}

/**
 * Whether launch options isolate the browser.
 *
 * @param options - Launch options, as a project resolves them.
 * @returns True when the browser launched with them is isolated.
 */
export function isIsolatingLaunch(options: LaunchOptionsWithArgs | undefined): boolean {
  return options?.proxy === undefined && isIsolatingArgs(options?.args ?? []);
}

/**
 * Rewrites arguments so the isolating rules come last and win.
 *
 * Every resolver, proxy and WebRTC IP-handling switch the caller passed is
 * dropped, in any spelling. Loopback mappings survive only when the caller's effective
 * rules were themselves isolating (the font-host blackhole); otherwise the
 * plain isolating rules are used.
 *
 * @param args - Caller's arguments.
 * @param mappings - Extra hosts to send to a port on 127.0.0.1.
 * @returns Arguments that isolate the browser.
 */
export function isolatingArgs(
  args: readonly string[],
  mappings: readonly LoopbackMapping[] = []
): string[] {
  for (const { host, port } of mappings) {
    if (!/^[\w.-]+$/.test(host) || !Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`invalid loopback mapping ${host} -> ${port}`);
    }
  }
  const current = effectiveResolverRules(args);
  const kept = isIsolatingRules(current) ? current : ISOLATING_RESOLVER_RULES;
  const rules = [...mappings.map(({ host, port }) => `MAP ${host} 127.0.0.1:${port}`), kept];
  const others = args.filter((arg) => {
    const name = parseSwitch(arg)?.name;
    return (
      name === undefined ||
      (name !== RESOLVER_SWITCH &&
        name !== NO_PROXY_SWITCH &&
        name !== WEBRTC_SWITCH &&
        !isProxySwitch(name))
    );
  });
  return [
    ...others,
    `--${RESOLVER_SWITCH}=${rules.join(', ')}`,
    `--${NO_PROXY_SWITCH}`,
    `--${WEBRTC_SWITCH}=${WEBRTC_POLICY}`,
  ];
}

/**
 * Returns launch options whose browser can resolve only the test server.
 *
 * @param options - Launch options to extend (left unchanged).
 * @param mappings - Hosts to send to a port on 127.0.0.1.
 * @returns A copy of the options with the isolating arguments.
 */
export function isolatedLaunchOptions<T extends LaunchOptionsWithArgs>(
  options?: T,
  mappings: readonly LoopbackMapping[] = []
): Omit<T, 'args'> & { args: string[] } {
  return { ...options, args: isolatingArgs(options?.args ?? [], mappings) };
}

/** Local bases of each scheme a request can use, for relative URLs. */
const LOCAL_BASES = ['http://localhost/', 'https://localhost/', 'ws://localhost/', 'wss://localhost/'];

/** A scheme at the start of a URL, as the URL parser recognises it. */
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * Whether a parsed URL is on the test server's hosts.
 *
 * @param url - A parsed URL.
 * @returns True for http(s) or ws(s) to a test-server host.
 */
function isLocal(url: URL): boolean {
  return /^(?:https?|wss?):$/.test(url.protocol) && TEST_SERVER_HOSTS.includes(url.hostname);
}

/**
 * Whether a URL stays on the test server's hosts, judged the way the
 * caller's URL parser will resolve it:
 *
 * - leading and trailing spaces and control characters are trimmed and
 *   tabs and line breaks removed, as the parser does;
 * - a string that then starts with a scheme (`http:host`, `HTTP:/host`,
 *   `https:host`) is absolute and judged on its own, because the parser
 *   ignores the base for it;
 * - anything else is relative, and must stay on a test-server host against
 *   a local base of every scheme, because the context's real base is either
 *   local (a non-local `baseURL` is refused) or absent.
 *
 * A string the parser rejects is not local.
 *
 * @param url - Absolute or relative URL.
 * @returns True when the URL cannot leave the machine.
 */
export function isLocalUrl(url: string): boolean {
  // Trim C0 controls and spaces (code points up to U+0020) at both ends.
  let first = 0;
  let last = url.length;
  while (first < last && url.charCodeAt(first) <= 0x20) first += 1;
  while (last > first && url.charCodeAt(last - 1) <= 0x20) last -= 1;
  const normalised = url.slice(first, last).replace(/[\t\n\r]/g, '');
  if (SCHEME.test(normalised)) return URL.canParse(normalised) && isLocal(new URL(normalised));
  return LOCAL_BASES.every((base) => URL.canParse(url, base) && isLocal(new URL(url, base)));
}
