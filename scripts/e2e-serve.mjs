#!/usr/bin/env node

/**
 * Cross-platform script to prepare and serve the Astro site for E2E tests.
 * This script runs the build prep and then starts astro preview in the
 * foreground: it lives as long as the server does and exits with its code.
 *
 * Environment:
 *   SKIP_PREP=1    never run `bun run e2e:prep`
 *   HOST, PORT     address to listen on (default 127.0.0.1:4173)
 *   E2E_DIST_DIR   serve this prebuilt directory instead of apps/site/dist
 *                  (implies SKIP_PREP; used by test/e2e-serve.test.ts)
 *   E2E_IGNORE_PREVIEW_LOCK=1
 *                  allow a second server from a checkout that already runs
 *                  one (skips Astro's duplicate-server check)
 */

import { execSync, spawn } from 'child_process';
import { existsSync } from 'fs';
import { createServer } from 'net';
import { constants } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = join(__dirname, '..');
const siteDir = join(rootDir, 'apps', 'site');
const customDistDir = process.env.E2E_DIST_DIR ? resolve(process.env.E2E_DIST_DIR) : undefined;
const distDir = customDistDir ?? join(siteDir, 'dist');

/**
 * Check if dist is already built (has index.html).
 */
function isSiteBuilt() {
  return existsSync(join(distDir, 'index.html'));
}

/**
 * Fail when something already listens on the address.
 *
 * @param {string} host - Host to bind.
 * @param {number} port - Port to bind.
 * @returns {Promise<void>} Resolves when the port is free.
 */
function assertPortFree(host, port) {
  return new Promise((resolvePromise, reject) => {
    const probe = createServer();
    probe.once('error', (error) => {
      reject(
        new Error(
          error.code === 'EADDRINUSE'
            ? `${host}:${port} is already in use. Stop that server or set PORT to a free port.`
            : `cannot bind ${host}:${port}: ${error.message}`
        )
      );
    });
    probe.listen(port, host, () => probe.close(() => resolvePromise()));
  });
}

try {
  // Step 1: Run the prep command (skip if already built, SKIP_PREP=1 or E2E_DIST_DIR)
  if (process.env.SKIP_PREP === '1') {
    console.log('Skipping e2e prep (SKIP_PREP=1)...');
  } else if (customDistDir) {
    console.log('Skipping e2e prep (E2E_DIST_DIR is set)...');
  } else if (isSiteBuilt()) {
    console.log('Skipping e2e prep (dist already exists)...');
  } else {
    console.log('Running e2e prep (build + Astro build)...');
    execSync('bun run e2e:prep', {
      cwd: rootDir,
      stdio: 'inherit',
      shell: true,
    });
  }

  // Step 2: Start astro preview
  const host = process.env.HOST ?? '127.0.0.1';
  const port = Number(process.env.PORT ?? 4173);
  if (isNaN(port) || port < 1 || port > 65535) {
    console.error(`Invalid PORT: ${process.env.PORT}. Must be a number between 1 and 65535.`);
    process.exit(1);
  }
  // Log the exact directory being served so a stale-serve can be diagnosed
  // from CI logs instead of inferred from screenshots (#670).
  console.log(`Serving ${distDir} via astro preview on http://${host}:${port}...`);
  const bunxCmd = process.platform === 'win32' ? 'bunx.cmd' : 'bunx';
  const serverArgs = [
    '--no-install',
    'astro',
    'preview',
    '--port',
    String(port),
    '--host',
    host,
  ];
  if (customDistDir) {
    serverArgs.push('--outDir', customDistDir);
  }
  if (process.env.E2E_IGNORE_PREVIEW_LOCK === '1') {
    // Opt-in only: lets a second server run from a checkout that already
    // has one (test/e2e-serve.test.ts uses it when a developer's own preview
    // server is running). It skips Astro's duplicate-server check and leaves
    // this server out of `.astro/preview.json`.
    serverArgs.push('--ignore-lock');
  }
  // astro preview falls forward to the next port when the requested one is
  // taken, which would leave this script logging one address and serving
  // another. Refuse a busy port instead.
  await assertPortFree(host, port);
  const serverProcess = spawn(bunxCmd, serverArgs, {
    cwd: siteDir,
    stdio: 'inherit',
    // Astro 7.4 detaches `astro preview` into a background daemon and returns
    // when it detects an AI agent (am-i-vibing, e.g. CLAUDECODE=1) on
    // non-Windows platforms. Playwright then reports "webServer exited early"
    // and the daemon is orphaned on the port (#1512). This is Astro's
    // documented opt-out; it keeps the server in the foreground and keeps the
    // preview lock, so a second server from the same checkout is refused.
    env: { ...process.env, ASTRO_PREVIEW_BACKGROUND: '0' },
  });
  // Handle spawn errors
  serverProcess.on('error', (error) => {
    console.error('Failed to start astro preview:', error.message);
    process.exit(1);
  });

  // The server is meant to run until it is stopped, so any exit ends this
  // script with the server's status (128 + signal number when signalled).
  let stopping = false;
  serverProcess.on('exit', (code, signal) => {
    if (signal) {
      console.log(`astro preview terminated by signal: ${signal}`);
      process.exit(128 + (constants.signals[signal] ?? 0));
    }
    if (code === 0 && !stopping) {
      // A server that leaves without being asked has not served anything
      // useful (for example it moved itself to the background), so this is
      // a failure even though it reported success.
      console.error('astro preview exited with code 0; it must stay in the foreground.');
      process.exit(1);
    }
    if (code !== 0) {
      console.error(`astro preview exited with code: ${code}`);
    }
    process.exit(code ?? 1);
  });

  // Shutdown handling: forward the signal and exit once the server has.
  const shutdown = (signal) => {
    console.log(`\nReceived ${signal}, shutting down astro preview...`);
    stopping = true;
    if (serverProcess.exitCode === null && serverProcess.signalCode === null) {
      serverProcess.kill(signal);
    }
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('exit', () => {
    if (serverProcess.exitCode === null && serverProcess.signalCode === null) {
      serverProcess.kill();
    }
  });
} catch (error) {
  console.error('Error running e2e serve:', error.message);
  process.exit(1);
}
