import { createRequire } from 'node:module';
import {
  _android,
  _electron,
  chromium,
  defineConfig,
  devices,
  firefox,
  request,
  test,
  webkit,
} from '@playwright/test';
import * as os from 'os';
import { isolatedLaunchOptions } from '../e2e/helpers/isolated-browser';
import { enforceIsolatedLaunch } from '../e2e/helpers/launch-guard';

// Every browser, context and Node-side request in this config's runner
// and workers stays on the test server, however a spec opens it (#1516).
// See `e2e/helpers/launch-guard.ts`.
enforceIsolatedLaunch({
  browserTypes: [chromium, firefox, webkit],
  otherLaunchers: [_electron, _android],
  request,
  // Bound now, so a spec that reassigns test.info cannot claim an exception.
  currentTest: test.info.bind(test),
  version: String(createRequire(import.meta.url)('@playwright/test/package.json').version),
});

/**
 * Playwright configuration for examples E2E tests.
 *
 * Runs against statically served example directories.
 * Uses chromium and firefox by default.
 *
 * @see https://playwright.dev/docs/test-configuration
 */

const platform = os.platform();
const platformName =
  platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : 'linux';

const isCI = !!process.env.CI;
const skipServer = process.env.PLAYWRIGHT_SKIP_SERVER === '1';
// Same PORT that `bun run e2e:start` listens on, so another checkout's
// server on the default port can be avoided (#1512).
const port = Number(process.env.PORT ?? 4173);

export default defineConfig({
  testDir: '.',
  testMatch: ['**/test/**/*.spec.ts'],

  // Run tests in parallel for faster execution
  fullyParallel: true,

  // Configure workers
  workers: isCI ? 2 : undefined,

  // Fail the build on CI if you accidentally left test.only in the source code
  forbidOnly: isCI,

  // Retry policy - no retries in CI
  retries: process.env.PLAYWRIGHT_RETRIES ? Number(process.env.PLAYWRIGHT_RETRIES) : 0,

  // Reporter configuration
  reporter: isCI
    ? [['github'], ['html', { outputFolder: 'playwright-report', open: 'never' }]]
    : [['html', { outputFolder: 'playwright-report', open: 'never' }]],

  // Browser projects
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 800 },
      },
    },
    // Firefox disabled - install issues in CI and redundant with Chromium coverage
    // {
    //   name: 'firefox',
    //   use: {
    //     ...devices['Desktop Firefox'],
    //     viewport: { width: 1280, height: 800 },
    //   },
    // },
  ],

  // Shared test configuration
  use: {
    // Base URL for navigation - examples are served from the site dist
    baseURL: `http://localhost:${port}`,

    // Take screenshots on failure
    screenshot: 'only-on-failure',

    // Record trace on first retry
    trace: 'on-first-retry',

    // Maximum time for actions like click/typing (ms)
    actionTimeout: 10000,

    // Chromium resolves no host but the test server, so every context and
    // page fails third-party requests at once, whoever opened it (#1516).
    launchOptions: isolatedLaunchOptions(),
  },

  // Web server configuration - serves the site with examples
  // Disabled when PLAYWRIGHT_SKIP_SERVER=1 (used when server is managed externally)
  webServer: skipServer
    ? undefined
    : {
        command: 'bun run e2e:start',
        port,
        cwd: '..',
        reuseExistingServer: !process.env.CI,
        timeout: 120 * 1000, // 2 minutes for build + serve
      },

  // Screenshot and snapshot settings
  expect: {
    toHaveScreenshot: {
      updateSnapshots: process.env.CI ? 'none' : 'missing',
      maxDiffPixels: 50,
      threshold: 0.05,
      animations: 'disabled',
    },
    timeout: 10000,
  },

  // Snapshot path template
  snapshotPathTemplate: `{testDir}/snapshots/${platformName}/{arg}.png`,

  // Test timeout
  timeout: 30000,
});
