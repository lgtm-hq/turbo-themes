import type { EntryPointAllowlist } from './entry-points';

/**
 * Samples for the entry-point audit's own tests (#1509). Kept out of the
 * spec so the spec's own source does not contain the code it describes.
 */

/** A minimal isolated repository the bypass samples are added to. */
export const SAMPLE_REPO: Readonly<Record<string, string>> = {
  'package.json': '{ "scripts": { "e2e": "playwright test" } }\n',
  'playwright.config.ts': [
    "import { defineConfig } from '@playwright/test';",
    "export default defineConfig({ testDir: './e2e' });",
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
  {
    name: 'external suite that is not opt-in',
    files: { 'e2e/remote.spec.ts': "import { test } from '@playwright/test';" },
    allow: { 'e2e/remote.spec.ts': { role: 'external', reason: 'sample' } },
    flags: ['e2e/remote.spec.ts'],
  },
];
