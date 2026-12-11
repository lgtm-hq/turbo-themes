import { isObject, refusal } from './guard-core';
import { isLocalUrl } from './isolated-browser';

/**
 * Which Playwright options may change where traffic goes (#1516).
 *
 * In an isolated test, every option of a launch, a persistent context, a
 * browser context or page, and a Node-side request context is checked
 * here, including defaults Playwright merges in from the project or
 * `test.use`. An option on the network list is refused with its name and
 * reason, unless its value is one the entry allows; an option on neither
 * list is refused as unknown. To use a new option, classify it here.
 * `third-party-isolation.spec.ts` fails when the installed Playwright
 * accepts an option that is on neither list.
 */

/** An option that can change where traffic goes. */
interface NetworkOption {
  /** Why it is refused. */
  readonly reason: string;
  /** Values that do not change the network path, if any. */
  readonly allow?: (value: unknown, own: OwnValues) => boolean;
}

/** Values the guard knows for the browser being launched. */
export interface OwnValues {
  /** Playwright's own executable for the browser type, if known. */
  readonly executablePath?: string;
}

/** Options that can change where traffic goes, with the reason. */
export const NETWORK_OPTIONS: Readonly<Record<string, NetworkOption>> = {
  proxy: { reason: 'sends traffic through another host' },
  clientCertificates: {
    reason: 'Playwright routes the context through its own Node-side SOCKS proxy, past the resolver rules',
  },
  ignoreDefaultArgs: {
    reason: 'drops the enforced switches from the real browser',
    allow: (value) => value === false,
  },
  executablePath: {
    reason: 'another binary need not honour the enforced switches',
    allow: (value, own) => own.executablePath !== undefined && value === own.executablePath,
  },
  channel: { reason: 'an installed browser can carry its own proxy policy' },
  env: { reason: 'environment variables (proxy settings, preloads) reach the browser process' },
  firefoxUserPrefs: { reason: 'Firefox preferences can configure a proxy' },
  baseURL: {
    reason: 'relative requests go to this origin',
    allow: (value) => typeof value === 'string' && isLocalUrl(value),
  },
};

/**
 * Options that do not change where traffic goes. `args` is listed because
 * the guard rewrites it (`isolatingArgs`) rather than refusing it.
 */
export const SAFE_OPTIONS: ReadonlySet<string> = new Set([
  // Launch.
  'args',
  'artifactsDir',
  'chromiumSandbox',
  'downloadsPath',
  'handleSIGHUP',
  'handleSIGINT',
  'handleSIGTERM',
  'headless',
  'logger',
  'slowMo',
  'timeout',
  'tracesDir',
  // Browser server: where it listens, not where the browser connects.
  // `allowedHosts` filters the inbound `Host` header values (DNS-rebinding
  // protection); it does not change where the browser sends traffic.
  'allowedHosts',
  'host',
  'port',
  'wsPath',
  // Browser context and page.
  'acceptDownloads',
  'bypassCSP',
  'colorScheme',
  'contrast',
  'deviceScaleFactor',
  'extraHTTPHeaders',
  'forcedColors',
  'geolocation',
  'hasTouch',
  'httpCredentials',
  'ignoreHTTPSErrors',
  'isMobile',
  'javaScriptEnabled',
  'locale',
  // Locators only match visible elements; no network effect.
  'locateOnlyVisible',
  'offline',
  'permissions',
  'recordHar',
  'recordVideo',
  'reducedMotion',
  'screen',
  'serviceWorkers',
  'storageState',
  'strictSelectors',
  'timezoneId',
  'userAgent',
  'viewport',
  // Request context.
  'failOnStatusCode',
  'maxRedirects',
]);

/**
 * Refuses every option that can change where traffic goes, and every
 * option that is not classified. Options whose value is `undefined` are
 * not set and are skipped.
 *
 * @param options - Options as Playwright will use them.
 * @param where - Method name, for the message.
 * @param own - Values the guard knows for the browser.
 */
export function checkOptions(options: unknown, where: string, own: OwnValues = {}): void {
  if (!isObject(options)) return;
  for (const [name, value] of Object.entries(options)) {
    if (value === undefined) continue;
    const network = NETWORK_OPTIONS[name];
    if (network !== undefined) {
      if (network.allow?.(value, own)) continue;
      throw refusal(`${where} with ${name} (${network.reason})`);
    }
    if (!SAFE_OPTIONS.has(name)) {
      throw refusal(
        `${where} with unknown option ${name}; classify it in e2e/helpers/option-classes.ts`
      );
    }
  }
}
