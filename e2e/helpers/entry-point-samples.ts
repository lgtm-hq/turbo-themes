import type { EntryPointAllowlist } from './entry-points';

/**
 * Static samples for the entry-point audit's own tests (#1509, #1516):
 * `SAMPLE_REPO`, `SAMPLE_ALLOWLIST`, `BYPASSES` and `CODE_ONLY_SAMPLE`
 * (`entry-point-audit.spec.ts`). Kept out of the spec so its own source
 * does not contain the code it describes. One of the two files with the
 * `samples` role; the runtime samples are in `runtime-bypass-samples.ts`.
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
    name: 'samples role on a third path next to the two sample files',
    files: { 'e2e/helpers/more-bypass-samples.ts': "export const S = 'await b.newPage();';" },
    allow: { 'e2e/helpers/more-bypass-samples.ts': { role: 'samples' } },
    flags: ['e2e/helpers/more-bypass-samples.ts'],
  },
  {
    name: 'code in the runtime sample file that opens a page',
    files: {
      'e2e/helpers/runtime-bypass-samples.ts': [
        "export const S = 'await b.newPage();';",
        'export const sample = `${await browser.newPage()}`;',
      ].join('\n'),
    },
    allow: { 'e2e/helpers/runtime-bypass-samples.ts': { role: 'samples' } },
    flags: ['e2e/helpers/runtime-bypass-samples.ts'],
  },
  {
    name: 'template interpolation in the sample file that opens a page',
    files: {
      'e2e/helpers/entry-point-samples.ts': 'export const sample = `${await browser.newPage()}`;',
    },
    allow: { 'e2e/helpers/entry-point-samples.ts': { role: 'samples' } },
    flags: ['e2e/helpers/entry-point-samples.ts'],
  },
  {
    name: 'code after a regular expression with a quote in the sample file',
    files: {
      'e2e/helpers/entry-point-samples.ts': [
        "const quote = /'/;",
        'export const open = async (b) => b.newPage();',
        "const end = '';",
      ].join('\n'),
    },
    allow: { 'e2e/helpers/entry-point-samples.ts': { role: 'samples' } },
    flags: ['e2e/helpers/entry-point-samples.ts'],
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
 * Source for the test of `codeOnly`: a comment, a string and template text
 * that name browser calls (not code), a template interpolation and a line
 * after a regular expression that contains a quote (code).
 */
export const CODE_ONLY_SAMPLE = [
  '// b.newPage() in a comment',
  "const sample = 'await b.newPage();';",
  'const template = `chromium.launch() ${b.newContext()}`;',
  "const quote = /'/;",
  'await browser.connect();',
].join('\n');
