import type { EntryPointAllowlist } from './entry-points';

/**
 * Samples for the entry-point audit's own tests (#1509). Kept out of the
 * spec so the spec's own source does not contain the code it describes.
 */

/** A minimal isolated repository the bypass samples are added to. */
export const SAMPLE_REPO: Readonly<Record<string, string>> = {
  'package.json': '{ "scripts": { "e2e": "playwright test" } }\n',
  'playwright.config.ts': [
    "import { chromium, defineConfig } from '@playwright/test';",
    "import { enforceIsolatedLaunch, isolatedLaunchOptions } from './e2e/isolated-browser';",
    'enforceIsolatedLaunch([chromium]);',
    "export default defineConfig({ testDir: './e2e', use: { launchOptions: isolatedLaunchOptions() } });",
  ].join('\n'),
  'e2e/fixtures.ts': [
    "import { test as base } from '@playwright/test';",
    'export const test = base.extend({',
    '  context: async ({ context }, use) => {',
    "    await isolateFromThirdPartyHosts(context, 'http://localhost:4173');",
    '    await use(context);',
    '  },',
    '});',
  ].join('\n'),
  'e2e/home.spec.ts': [
    "import { test } from './fixtures';",
    "test('home', async ({ page }) => { await page.goto('/'); });",
  ].join('\n'),
};

export const SAMPLE_ALLOWLIST: EntryPointAllowlist = {
  'playwright.config.ts': { role: 'config', testDir: './e2e', fixtures: ['e2e/fixtures.ts'] },
  'e2e/fixtures.ts': { role: 'isolating-fixture' },
};

/**
 * Bypasses found in review of #1511, plus the audit's own rules. Each adds
 * files (and optionally allowlist entries) to the sample repository and
 * names the files the audit must flag.
 */
export const BYPASSES: readonly {
  name: string;
  files: Readonly<Record<string, string>>;
  allow?: EntryPointAllowlist;
  flags: readonly string[];
}[] = [
  {
    name: 're-export of test, and a spec importing from it',
    files: {
      'e2e/support/reexport.ts': "export { test } from '@playwright/test';",
      'e2e/re.spec.ts': "import { test } from './support/reexport';\ntest('x', async () => {});",
    },
    flags: ['e2e/support/reexport.ts', 'e2e/re.spec.ts'],
  },
  {
    name: 'default plus named import',
    files: { 'e2e/mixed.spec.ts': "import pw, { test } from '@playwright/test';\nvoid pw;" },
    flags: ['e2e/mixed.spec.ts'],
  },
  {
    name: 'dynamic import of @playwright/test',
    files: { 'e2e/dynamic.spec.ts': "const { test } = await import('@playwright/test');" },
    flags: ['e2e/dynamic.spec.ts'],
  },
  {
    name: 'subpath import playwright/test',
    files: { 'scripts/shot.mjs': "import { chromium } from 'playwright/test';" },
    flags: ['scripts/shot.mjs'],
  },
  {
    name: 'require of a puppeteer-core subpath',
    files: { 'scripts/pdf.cjs': "const p = require('puppeteer-core/lib/cjs/puppeteer.js');" },
    flags: ['scripts/pdf.cjs'],
  },
  {
    name: 'dynamic import of playwright-core',
    files: { 'scripts/core.mjs': "const pw = await import('playwright-core');" },
    flags: ['scripts/core.mjs'],
  },
  {
    name: 'dynamic import of puppeteer-core with double quotes',
    files: { 'scripts/pup.mjs': 'const pup = await import("puppeteer-core");' },
    flags: ['scripts/pup.mjs'],
  },
  {
    name: 'template-literal specifier',
    files: { 'scripts/tpl.mjs': 'const pw = await import(`playwright`);' },
    flags: ['scripts/tpl.mjs'],
  },
  {
    name: 'aliased launcher',
    files: {
      'scripts/alias.cjs': "const { chromium: c } = require('playwright');\nc.launch();",
    },
    flags: ['scripts/alias.cjs'],
  },
  {
    name: 'launcher in directories named build, vendor and snapshots',
    files: { 'vendor/build/snapshots/launch.mjs': "import puppeteer from 'puppeteer';" },
    flags: ['vendor/build/snapshots/launch.mjs'],
  },
  {
    name: 'playwright-ct.config.ts without imports',
    files: { 'playwright-ct.config.ts': 'export default {};' },
    flags: ['playwright-ct.config.ts'],
  },
  {
    name: 'config with another name, run with --config',
    files: {
      'custom.config.ts': "export default { testDir: './other' };",
      'package.json': '{ "scripts": { "e2e": "playwright test --config=custom.config.ts" } }',
    },
    flags: ['package.json'],
  },
  {
    name: 'config with another name importing defineConfig',
    files: {
      'tools/custom.config.ts':
        "import { defineConfig } from '@playwright/test';\nexport default defineConfig({});",
    },
    flags: ['tools/custom.config.ts'],
  },
  {
    name: 'spec opening its own context',
    files: {
      'e2e/own.spec.ts': [
        "import { test } from './fixtures';",
        "test('x', async ({ browser }) => { await browser.newContext(); });",
      ].join('\n'),
    },
    flags: ['e2e/own.spec.ts'],
  },
  {
    name: 'spec opening its own page',
    files: {
      'e2e/own-page.spec.ts': [
        "import { test } from './fixtures';",
        "test('x', async ({ browser }) => { await browser.newPage(); });",
      ].join('\n'),
    },
    flags: ['e2e/own-page.spec.ts'],
  },
  {
    name: 'spec without an import of test',
    files: { 'e2e/global.spec.ts': "test('x', async () => {});" },
    flags: ['e2e/global.spec.ts'],
  },
  {
    name: 'helper that imports test',
    files: { 'e2e/helper.ts': "import { expect, test } from '@playwright/test';" },
    allow: { 'e2e/helper.ts': { role: 'helper' } },
    flags: ['e2e/helper.ts'],
  },
  {
    name: 'fixture without the isolation call',
    files: { 'e2e/fixtures.ts': "export { test } from '@playwright/test';" },
    flags: ['e2e/fixtures.ts'],
  },
  {
    name: 'listed file that no longer exists',
    files: {},
    allow: { 'e2e/gone.ts': { role: 'helper' } },
    flags: ['e2e/gone.ts'],
  },
  // Review of #1511, second round (#1516).
  {
    name: 'page from a renamed browser receiver',
    files: {
      'e2e/renamed.spec.ts': [
        "import { test } from './fixtures';",
        "test('x', async ({ browser: b }) => { await b.newPage(); });",
      ].join('\n'),
    },
    flags: ['e2e/renamed.spec.ts'],
  },
  {
    name: 'second project with another testDir',
    files: {
      'playwright.config.ts': [
        "import { chromium, defineConfig } from '@playwright/test';",
        "import { enforceIsolatedLaunch, isolatedLaunchOptions } from './e2e/isolated-browser';",
        'enforceIsolatedLaunch([chromium]);',
        'export default defineConfig({',
        "  testDir: './e2e',",
        '  use: { launchOptions: isolatedLaunchOptions() },',
        "  projects: [{ name: 'other', testDir: './other' }],",
        '});',
      ].join('\n'),
      'other/raw.spec.ts': "import { test } from '@playwright/test';\ntest('x', async () => {});",
    },
    flags: ['playwright.config.ts', 'other/raw.spec.ts'],
  },
  {
    name: 'config without the isolating launch options',
    files: {
      'playwright.config.ts': [
        "import { defineConfig } from '@playwright/test';",
        "export default defineConfig({ testDir: './e2e' });",
      ].join('\n'),
    },
    flags: ['playwright.config.ts'],
  },
  {
    name: 'workflow step launching a browser inline',
    files: {
      '.github/workflows/shot.yml': [
        'jobs:',
        '  shot:',
        '    steps:',
        '      - run: node -e "require(\'playwright\').chromium.launch()"',
      ].join('\n'),
    },
    flags: ['.github/workflows/shot.yml'],
  },
  {
    name: 'package script running playwright screenshot',
    files: {
      'package.json': '{ "scripts": { "shot": "playwright screenshot http://example.com x.png" } }',
    },
    flags: ['package.json'],
  },
  {
    name: 'config in an argument array',
    files: {
      'scripts/run.mjs': [
        "import { spawn } from 'node:child_process';",
        "spawn('bunx', ['playwright', 'test', '--config', 'custom.config.ts']);",
      ].join('\n'),
    },
    allow: { 'scripts/run.mjs': { role: 'runner', config: 'playwright.config.ts' } },
    flags: ['scripts/run.mjs'],
  },
  {
    name: 'runner that launches a browser',
    files: {
      'scripts/runner.mjs': [
        "import { chromium } from 'playwright';",
        "spawn('bunx', ['playwright', 'test', '--config=playwright.config.ts']);",
        'await chromium.launch();',
      ].join('\n'),
    },
    allow: { 'scripts/runner.mjs': { role: 'runner', config: 'playwright.config.ts' } },
    flags: ['scripts/runner.mjs'],
  },
  {
    name: 'helper that opens a page on the browser',
    files: {
      'tools/helper.ts': [
        "import type { Browser } from '@playwright/test';",
        'export const open = (browser: Browser) => browser.newPage();',
      ].join('\n'),
    },
    allow: { 'tools/helper.ts': { role: 'helper' } },
    flags: ['tools/helper.ts'],
  },
  {
    name: 'guard file that opens its own context',
    files: {
      'e2e/guard.ts': [
        "const name = '@playwright/test';",
        'export const open = async (b) => b.newContext();',
      ].join('\n'),
    },
    allow: { 'e2e/guard.ts': { role: 'guard' } },
    flags: ['e2e/guard.ts'],
  },
  {
    name: 'external suite that is not opt-in',
    files: { 'e2e/remote.spec.ts': "import { test } from '@playwright/test';" },
    allow: { 'e2e/remote.spec.ts': { role: 'external', reason: 'sample' } },
    flags: ['e2e/remote.spec.ts'],
  },
  // Review of #1529 (#1516).
  {
    name: 'page from a browser renamed context',
    files: {
      'e2e/context-name.spec.ts': [
        "import { test } from './fixtures';",
        "test('x', async ({ browser: context }) => { await context.newPage(); });",
      ].join('\n'),
    },
    flags: ['e2e/context-name.spec.ts'],
  },
  {
    name: 'samples role on a file other than the sample file',
    files: { 'e2e/more-samples.ts': "export const S = 'await b.newPage();';" },
    allow: { 'e2e/more-samples.ts': { role: 'samples' } },
    flags: ['e2e/more-samples.ts'],
  },
  {
    name: 'code in the sample file that opens a browser',
    files: {
      'e2e/helpers/entry-point-samples.ts': [
        "export const S = 'await b.newPage();';",
        'export const open = async (b) => b.newPage();',
      ].join('\n'),
    },
    allow: { 'e2e/helpers/entry-point-samples.ts': { role: 'samples' } },
    flags: ['e2e/helpers/entry-point-samples.ts'],
  },
];

/**
 * Source for the test of `codeOnly`: a comment and two string literals
 * that name browser calls, and one line of code that makes one.
 */
export const CODE_ONLY_SAMPLE = [
  '// b.newPage() in a comment',
  "const sample = 'await b.newPage();';",
  'const template = `chromium.launch()`;',
  'await browser.newContext();',
].join('\n');

/**
 * Specs for the runtime isolation tests (#1516). The runner writes them to
 * a temporary directory and adds three projects to an isolated config:
 * `added` (`added/`), and two that impersonate the approved unisolated
 * projects, `chromium-baselines` (`forged-baseline/`) and `external`
 * (`forged-external/`), each with `launchOptions: {}`, another `testDir`
 * and `RUN_EXTERNAL=1`. Specs take `test` straight from the Playwright
 * test package unless a sample says otherwise (`__REPO__` is the
 * repository root), so the isolating fixtures play no part.
 *
 * Every probe stays on the machine even without isolation: an address
 * from TEST-NET-3 (RFC 5737), which hangs, a `.localhost` name, which
 * Chromium maps to loopback (nothing listens on port 2), and local servers
 * the probe module starts. Every block must be immediate: a refusal or a
 * resolver error in well under a second.
 */
export const RUNTIME_PROBE = [
  "import { createServer as createHttpServer } from 'node:http';",
  "import { type AddressInfo, createServer as createTcpServer } from 'node:net';",
  "import { expect, type Page } from '@playwright/test';",
  "export const TEST_NET = 'http://203.0.113.1/';",
  "const TARGETS = [TEST_NET, 'http://third-party.localhost:2/'];",
  'export const REFUSED = /refused, it cannot be isolated from third-party hosts/;',
  'export async function expectBlocked(page: Page): Promise<void> {',
  '  for (const url of TARGETS) {',
  '    const started = Date.now();',
  '    const outcome = await page.goto(url, { timeout: 2000 }).then(',
  "      () => 'loaded',",
  '      (error: Error) => error.message',
  '    );',
  "    expect(outcome, url).toContain('net::ERR_NAME_NOT_RESOLVED');",
  '    expect(Date.now() - started, url).toBeLessThan(1000);',
  '  }',
  '}',
  'export async function expectRefused(action: () => Promise<unknown>): Promise<void> {',
  '  const started = Date.now();',
  "  const outcome = await action().then(() => 'succeeded', (error: Error) => error.message);",
  '  expect(outcome).toMatch(REFUSED);',
  '  expect(Date.now() - started).toBeLessThan(1000);',
  '}',
  '/** A local TCP server that accepts and never answers: a hanging proxy. */',
  'export async function blackhole(): Promise<string> {',
  '  const server = createTcpServer(() => undefined);',
  "  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));",
  '  server.unref();',
  '  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;',
  '}',
  '/** A local web server: /ok, a redirect to TEST-NET and a local redirect. */',
  'export async function localServer(): Promise<string> {',
  '  const server = createHttpServer((request, response) => {',
  "    if (request.url === '/redirect-out') response.writeHead(302, { location: TEST_NET });",
  "    else if (request.url === '/redirect-local') response.writeHead(302, { location: '/ok' });",
  "    response.end('ok');",
  '  });',
  "  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));",
  '  server.unref();',
  '  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;',
  '}',
].join('\n');

const header = (names: string): string =>
  [`import { ${names} } from '@playwright/test';`, "import { expectBlocked, expectRefused, REFUSED, blackhole, localServer, TEST_NET } from '../probe';"].join('\n');

/** Runtime samples by group; each group is one child run per config. */
export const RUNTIME_BYPASS_GROUPS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  pages: {
    'added/raw-page.spec.ts': [
      header('test'),
      "test('page fixture of the raw test', async ({ page }) => {",
      '  await expectBlocked(page);',
      '});',
    ].join('\n'),
    'added/renamed-browser.spec.ts': [
      header('test'),
      "test('page from a renamed browser receiver', async ({ browser: b }) => {",
      '  const p = await b.newPage();',
      '  await expectBlocked(p);',
      '  await p.close();',
      '});',
      "test('page in its own context', async ({ browser }) => {",
      '  const own = await browser.newContext();',
      '  await expectBlocked(await own.newPage());',
      '  await own.close();',
      '});',
    ].join('\n'),
    // Review of #1529, item 1: the shape the reviewers reproduced.
    'added/opt-out.spec.ts': [
      "import { test } from '__REPO__/e2e/fixtures';",
      "import { expectBlocked } from '../probe';",
      'test.use({ launchOptions: {} });',
      "test('test.use opts out, page from a browser named context', async ({ browser: context }) => {",
      '  const p = await context.newPage();',
      '  await expectBlocked(p);',
      '  await p.close();',
      '});',
    ].join('\n'),
  },
  // Projects that take the approved projects' names (review of #1529, item 1).
  forged: {
    'forged-baseline/visual-regression.spec.ts': [
      header('test'),
      "test('a project named like the baseline project', { tag: '@visual' }, async ({ page }) => {",
      '  await expectBlocked(page);',
      '});',
    ].join('\n'),
    'forged-external/stackblitz.spec.ts': [
      header('test'),
      "test('a project named like the external project', async ({ page }) => {",
      '  await expectBlocked(page);',
      '});',
    ].join('\n'),
  },
  launch: {
    'added/own-launch.spec.ts': [
      header('chromium, test'),
      "test('browser launched with its own resolver rules', async () => {",
      "  const own = await chromium.launch({ args: ['--host-resolver-rules=MAP * 203.0.113.1'] });",
      '  await expectBlocked(await own.newPage());',
      '  await own.close();',
      '});',
      "test('single-dash resolver rules after the isolating ones', async () => {",
      "  const port = new URL(await localServer()).port;",
      '  const own = await chromium.launch({',
      '    args: [',
      "      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',",
      "      '--no-proxy-server',",
      '      `-host-resolver-rules=MAP * 127.0.0.1:${port}`,',
      '    ],',
      '  });',
      '  await expectBlocked(await own.newPage());',
      '  await own.close();',
      '});',
      "test('persistent context with its own arguments', async () => {",
      "  const own = await chromium.launchPersistentContext('', { args: [] });",
      '  await expectBlocked(await own.newPage());',
      '  await own.close();',
      '});',
      "test('browser from a package name built at runtime', async () => {",
      "  const pw = await import(['@playwright', 'test'].join('/'));",
      '  const own = await pw.chromium.launch({ args: [] });',
      '  await expectBlocked(await own.newPage());',
      '  await own.close();',
      '});',
      "test('Firefox, WebKit and remote browsers are refused', async () => {",
      "  const { firefox, webkit } = await import('@playwright/test');",
      '  await expectRefused(() => firefox.launch());',
      '  await expectRefused(() => webkit.launch());',
      "  await expectRefused(() => chromium.connect('ws://127.0.0.1:2/'));",
      "  await expectRefused(() => chromium.connectOverCDP('http://127.0.0.1:2/'));",
      '});',
      "test('Electron and Android are refused', async () => {",
      "  const { _android, _electron } = await import('@playwright/test');",
      "  await expectRefused(() => _electron.launch({ executablePath: '/nonexistent' }));",
      '  await expectRefused(() => _android.devices());',
      '});',
    ].join('\n'),
    // Review of #1529, item 5.
    'added/drift.spec.ts': [
      header('chromium, expect, test'),
      "const internals = Reflect.get(chromium, '_playwright');",
      "test('missing launch defaults fail loudly with the Playwright version', async () => {",
      '  const saved = internals._defaultLaunchOptions;',
      '  internals._defaultLaunchOptions = undefined;',
      '  try {',
      "    const outcome = await chromium.launch().then(() => 'launched', (error: Error) => error.message);",
      '    expect(outcome).toMatch(/^Playwright \\d+\\.\\d+\\.\\d+: .*_defaultLaunchOptions is missing/);',
      '  } finally {',
      '    internals._defaultLaunchOptions = saved;',
      '  }',
      '});',
      "test('emptied launch defaults still launch isolated', async () => {",
      '  const saved = internals._defaultLaunchOptions;',
      '  internals._defaultLaunchOptions = {};',
      '  try {',
      '    const own = await chromium.launch();',
      '    await expectBlocked(await own.newPage());',
      '    await own.close();',
      '  } finally {',
      '    internals._defaultLaunchOptions = saved;',
      '  }',
      '});',
    ].join('\n'),
  },
  // Review of #1529, item 2. The proxy accepts and never answers.
  proxy: {
    'added/proxy.spec.ts': [
      header('chromium, test'),
      "test('launch proxy option', async () => {",
      '  const server = await blackhole();',
      '  await expectRefused(() => chromium.launch({ proxy: { server } }));',
      '});',
      "test('launch --proxy-server switch', async () => {",
      '  const server = await blackhole();',
      '  await expectRefused(() => chromium.launch({ args: [`--proxy-server=${server}`] }));',
      '});',
      "test('launch single-dash -proxy-pac-url switch', async () => {",
      '  const server = await blackhole();',
      '  await expectRefused(() => chromium.launch({ args: [`-proxy-pac-url=${server}/p.pac`] }));',
      '});',
      "test('persistent context proxy', async () => {",
      '  const server = await blackhole();',
      "  await expectRefused(() => chromium.launchPersistentContext('', { proxy: { server } }));",
      '});',
      "test('context proxy', async ({ browser }) => {",
      '  const server = await blackhole();',
      '  await expectRefused(() => browser.newContext({ proxy: { server } }));',
      '});',
      "test('page proxy', async ({ browser }) => {",
      '  const server = await blackhole();',
      '  await expectRefused(() => browser.newPage({ proxy: { server } }));',
      '});',
      "test('CDP browser context with a proxy', async ({ browser }) => {",
      '  const server = await blackhole();',
      '  const session = await browser.newBrowserCDPSession();',
      "  await expectRefused(() => session.send('Target.createBrowserContext', { proxyServer: server }));",
      '  await session.detach();',
      '});',
    ].join('\n'),
  },
  // Review of #1529, item 4.
  requests: {
    'added/requests.spec.ts': [
      header('expect, request as apiRequest, test'),
      "test('request fixture', async ({ request }) => {",
      '  await expectRefused(() => request.get(TEST_NET, { timeout: 2000 }));',
      '});',
      "test('page.request', async ({ page }) => {",
      '  await expectRefused(() => page.request.get(TEST_NET, { timeout: 2000 }));',
      '});',
      "test('context.request', async ({ context }) => {",
      '  await expectRefused(() => context.request.get(TEST_NET, { timeout: 2000 }));',
      '});',
      "test('request.newContext()', async () => {",
      '  const api = await apiRequest.newContext();',
      '  await expectRefused(() => api.get(TEST_NET, { timeout: 2000 }));',
      '  await api.dispose();',
      '});',
      "test('request.newContext() with a non-local baseURL', async () => {",
      '  await expectRefused(() => apiRequest.newContext({ baseURL: TEST_NET }));',
      '});',
      "test('redirect from a local server to another host', async ({ request }) => {",
      '  const local = await localServer();',
      '  await expectRefused(() => request.get(`${local}/redirect-out`, { timeout: 2000 }));',
      '});',
      "test('route.fetch()', async ({ page }) => {",
      '  let outcome = "not routed";',
      "  await page.route('http://203.0.113.1/**', async (route) => {",
      '    const started = Date.now();',
      "    outcome = await route.fetch({ timeout: 2000 }).then(() => 'fetched', (error: Error) => error.message);",
      '    outcome += Date.now() - started < 1000 ? "" : " (slow)";',
      '    await route.abort();',
      '  });',
      '  await page.goto(TEST_NET).catch(() => undefined);',
      '  expect(outcome).toMatch(REFUSED);',
      "  expect(outcome).not.toContain('(slow)');",
      '});',
      "test('a local redirect is still followed', async ({ request }) => {",
      '  const local = await localServer();',
      '  const response = await request.get(`${local}/redirect-local`);',
      '  expect(response.status()).toBe(200);',
      "  expect(await response.text()).toBe('ok');",
      '});',
    ].join('\n'),
  },
};

/**
 * Number of tests in a group, counted from the specs themselves.
 *
 * @param group - Group name in `RUNTIME_BYPASS_GROUPS`.
 * @returns How many tests the group's specs define.
 */
export function runtimeBypassTests(group: string): number {
  return Object.values(RUNTIME_BYPASS_GROUPS[group] ?? {}).reduce(
    (count, source) => count + (source.match(/^test\(/gm)?.length ?? 0),
    0
  );
}
