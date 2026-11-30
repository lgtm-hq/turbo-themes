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
];

/**
 * Specs for the browser-level isolation test (#1516). Each opens a page
 * a different way, under a project the test adds to an isolated config
 * with its own `testDir`, and takes `test` straight from
 * `@playwright/test`, so the isolating fixtures play no part. Every page
 * must fail third-party requests with a resolver error in well under a
 * second; launches the resolver rules cannot isolate must be refused.
 *
 * The targets never leave the machine even without isolation: an address
 * from TEST-NET-3 (RFC 5737), which hangs, and a `.localhost` name, which
 * Chromium maps to loopback, where nothing listens on port 2.
 */
export const RUNTIME_BYPASS_SPECS: Readonly<Record<string, string>> = {
  'probe.ts': [
    "import { expect, type Page } from '@playwright/test';",
    "const TARGETS = ['http://203.0.113.1/', 'http://third-party.localhost:2/'];",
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
    'export const REFUSED = /cannot be isolated|bypasses the isolating/;',
  ].join('\n'),
  'raw-page.spec.ts': [
    "import { test } from '@playwright/test';",
    "import { expectBlocked } from './probe';",
    "test('page fixture of the raw test', async ({ page }) => {",
    '  await expectBlocked(page);',
    '});',
  ].join('\n'),
  'renamed-browser.spec.ts': [
    "import { test } from '@playwright/test';",
    "import { expectBlocked } from './probe';",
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
  'own-launch.spec.ts': [
    "import { chromium, test } from '@playwright/test';",
    "import { expectBlocked } from './probe';",
    "test('browser launched with its own arguments', async () => {",
    "  const own = await chromium.launch({ args: ['--host-resolver-rules=MAP * 203.0.113.1'] });",
    '  await expectBlocked(await own.newPage());',
    '  await own.close();',
    '});',
    "test('persistent context with its own arguments', async () => {",
    "  const own = await chromium.launchPersistentContext('', { args: [] });",
    '  await expectBlocked(await own.newPage());',
    '  await own.close();',
    '});',
  ].join('\n'),
  'runtime-name.spec.ts': [
    "import { test } from '@playwright/test';",
    "import { expectBlocked } from './probe';",
    "test('browser from a package name built at runtime', async () => {",
    "  const pw = await import(['@playwright', 'test'].join('/'));",
    '  const own = await pw.chromium.launch({ args: [] });',
    '  await expectBlocked(await own.newPage());',
    '  await own.close();',
    '});',
  ].join('\n'),
  'refused.spec.ts': [
    "import { chromium, expect, firefox, test, webkit } from '@playwright/test';",
    "import { REFUSED } from './probe';",
    "test('launches the resolver rules cannot isolate are refused', async () => {",
    '  await expect(firefox.launch()).rejects.toThrow(REFUSED);',
    '  await expect(webkit.launch()).rejects.toThrow(REFUSED);',
    "  await expect(chromium.connect('ws://127.0.0.1:9/')).rejects.toThrow(REFUSED);",
    "  await expect(chromium.connectOverCDP('http://127.0.0.1:9/')).rejects.toThrow(REFUSED);",
    '  await expect(',
    "    chromium.launch({ proxy: { server: 'http://127.0.0.1:9' } })",
    '  ).rejects.toThrow(REFUSED);',
    '});',
  ].join('\n'),
};

/** Tests in `RUNTIME_BYPASS_SPECS`. */
export const RUNTIME_BYPASS_TESTS = 7;
