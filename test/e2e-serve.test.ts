/**
 * The E2E web server (`bun run e2e:start`, scripts/e2e-serve.mjs) must stay
 * in the foreground for as long as it serves: the Playwright `webServer`
 * treats an early exit as a failed start (#1512).
 *
 * Astro 7 detaches `astro preview` into a background daemon when it detects
 * an AI agent, so one case sets the marker Astro looks for (CLAUDECODE=1) to
 * reproduce that everywhere, including CI where no agent is present.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

const repoRoot = join(__dirname, '..');
const HOST = '127.0.0.1';
const MARKER = 'e2e-serve fixture page';
const PREVIEW_LOCK = join(repoRoot, 'apps', 'site', '.astro', 'preview.json');

/**
 * Environment for the server under test. The default path, which keeps
 * Astro's duplicate-server check, is what these tests exercise. Only when a
 * live preview server already runs from this checkout (a developer's own)
 * does the test opt out of that check, so it can run alongside it.
 */
function lockEnv(): Record<string, string> {
  try {
    const { pid } = JSON.parse(readFileSync(PREVIEW_LOCK, 'utf8')) as { pid?: number };
    if (typeof pid === 'number') {
      process.kill(pid, 0);
      return { E2E_IGNORE_PREVIEW_LOCK: '1' };
    }
  } catch {
    // No lock file, or the recorded process is gone: use the default path.
  }
  return {};
}

let fixtureDir: string;
let server: ChildProcess | undefined;
let output = '';

/** Asks the OS for a free TCP port on the loopback interface. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, HOST, () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port'))
      );
    });
  });
}

/**
 * GETs a URL with node:http (the suite's happy-dom `fetch` is not a real
 * HTTP client), returning undefined while nothing is listening.
 */
async function tryFetch(url: string): Promise<{ status: number; body: string } | undefined> {
  return new Promise((resolve) => {
    const request = get(url, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (body += chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
      response.on('error', () => resolve(undefined));
    });
    request.on('error', () => resolve(undefined));
    request.setTimeout(2_000, () => request.destroy());
  });
}

/** Resolves once the child has exited, with its code or signal. */
function exited(child: ChildProcess): Promise<{ code: number | null; signal: string | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
}

/** Polls until the URL answers or the server process exits. */
async function waitUntilServing(url: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (await tryFetch(url)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Signals the server's whole process group, the way the test runner stops it. */
function stopGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (child.pid) process.kill(-child.pid, signal);
  } catch {
    // Already gone.
  }
}

beforeEach(() => {
  fixtureDir = mkdtempSync(join(tmpdir(), 'e2e-serve-'));
  writeFileSync(
    join(fixtureDir, 'index.html'),
    `<!doctype html><html><head><title>fixture</title></head><body>${MARKER}</body></html>`
  );
  output = '';
});

afterEach(async () => {
  if (server) {
    stopGroup(server, 'SIGKILL');
    await exited(server);
  }
  // A detached Astro daemon (the #1512 failure) prints its pid; do not leak it.
  for (const match of output.matchAll(/running at \S+ \(pid (\d+)\)/g)) {
    try {
      process.kill(Number(match[1]), 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  server = undefined;
  rmSync(fixtureDir, { recursive: true, force: true });
});

describe.each([
  { name: 'when Astro detects an AI agent', env: { CLAUDECODE: '1' } },
  { name: 'in the inherited environment', env: {} },
])('bun run e2e:start $name', ({ env }) => {
  test('stays in the foreground, serves the home page and stops on SIGTERM', async () => {
    const port = await freePort();
    const url = `http://${HOST}:${port}/`;
    server = spawn('bun', ['run', 'e2e:start'], {
      cwd: repoRoot,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env, ...lockEnv(), HOST, PORT: String(port), E2E_DIST_DIR: fixtureDir },
    });
    server.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
    server.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));

    await waitUntilServing(url, server);
    await new Promise((resolve) => setTimeout(resolve, 3_000));

    expect(server.exitCode, output).toBeNull();
    expect(server.signalCode, output).toBeNull();
    expect(output).toContain(`Serving ${fixtureDir} via astro preview on ${url.slice(0, -1)}`);
    const response = await tryFetch(url);
    expect(response?.status, output).toBe(200);
    expect(response?.body).toContain(MARKER);

    stopGroup(server, 'SIGTERM');
    const { code, signal } = await exited(server);
    expect(code !== null || signal !== null).toBe(true);
    // The wrapper can exit a moment before the server has finished closing,
    // so give the port a short, bounded time to go quiet.
    const deadline = Date.now() + 5_000;
    let stillServing = await tryFetch(url);
    while (stillServing !== undefined && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      stillServing = await tryFetch(url);
    }
    expect(stillServing, 'port still served 5 s after SIGTERM').toBeUndefined();
  }, 60_000);
});

describe('bun run e2e:start on a busy port', () => {
  test('refuses to start instead of serving on another port', async () => {
    const port = await freePort();
    const holder = createServer();
    await new Promise<void>((resolve, reject) => {
      holder.once('error', reject);
      holder.listen(port, HOST, resolve);
    });
    // astro preview would fall forward to the next port. Only assert that
    // port stays quiet when nothing unrelated was answering there already.
    const nextUrl = `http://${HOST}:${port + 1}/`;
    const nextWasQuiet = (await tryFetch(nextUrl)) === undefined;
    try {
      server = spawn('bun', ['run', 'e2e:start'], {
        cwd: repoRoot,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...lockEnv(), HOST, PORT: String(port), E2E_DIST_DIR: fixtureDir },
      });
      server.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
      server.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));

      const { code } = await exited(server);

      expect(code, output).toBe(1);
      expect(output).toContain(`${HOST}:${port} is already in use`);
      if (nextWasQuiet) {
        expect(await tryFetch(nextUrl), 'server fell forward to the next port').toBeUndefined();
      }
    } finally {
      await new Promise<void>((resolve) => holder.close(() => resolve()));
    }
  }, 30_000);
});

