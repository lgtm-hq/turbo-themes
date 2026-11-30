/**
 * Runtime samples for the isolation tests (#1516): `RUNTIME_PROBE`,
 * `RUNTIME_BYPASS_GROUPS`, `runtimeBypassTests` and `REPO_IMPORT_SAMPLE`
 * (`third-party-isolation.spec.ts`, `isolation-rules.spec.ts`). Kept out of
 * the specs so their own source does not contain the code it describes.
 * One of the two files with the `samples` role; the static audit samples
 * are in `entry-point-samples.ts`.
 */

/** A spec line with a `'__REPO__/…'` specifier, for `resolveRepoImports`. */
export const REPO_IMPORT_SAMPLE = "import { test } from '__REPO__/e2e/fixtures';";

/**
 * Specs for the runtime isolation tests (#1516), by group. A group runs
 * either in three projects added to each isolated config (`added`, and two
 * that impersonate the approved projects, `chromium-baselines` and
 * `external`, with `launchOptions: {}`, another `testDir` and
 * `RUN_EXTERNAL=1`), or in a copy of the site config where a test can hold
 * a real exception (see `RuntimeGroup`). Specs take `test` straight from
 * the Playwright test package unless a sample says otherwise
 * (`'__REPO__/…'` is a repository path), so the isolating fixtures play no
 * part.
 *
 * Every probe stays on the machine even without isolation: an address
 * from TEST-NET-3 (RFC 5737), which hangs, a `.localhost` name, which
 * Chromium maps to loopback (nothing listens on port 2), and local TCP,
 * HTTP and UDP servers the probe module starts. Every block must be
 * immediate: a refusal or a resolver error in well under a second.
 */
export const RUNTIME_PROBE = [
  "import { createSocket } from 'node:dgram';",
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
  '/**',
  ' * A local web server: /ok, /redirect-out (to TEST-NET), /redirect-local,',
  ' * /r/<status> (to /echo), /x/<status> (to /echo on another origin), /echo',
  ' * (method, body, Authorization and Content-Type as JSON) and /form (a form',
  ' * that POSTs itself to /r/302).',
  ' */',
  'export async function localServer(): Promise<string> {',
  '  const server = createHttpServer((request, response) => {',
  '    const chunks: Buffer[] = [];',
  "    request.on('data', (chunk: Buffer) => chunks.push(chunk));",
  "    request.on('end', () => {",
  "      const url = request.url ?? '/';",
  '      const port = (server.address() as AddressInfo).port;',
  '      const hop = /^\\/([rx])\\/(\\d{3})$/.exec(url);',
  "      if (url === '/redirect-out') response.writeHead(302, { location: TEST_NET });",
  "      else if (url === '/redirect-local') response.writeHead(302, { location: '/ok' });",
  '      else if (hop) {',
  "        const location = hop[1] === 'x' ? `http://localhost:${port}/echo` : '/echo';",
  '        response.writeHead(Number(hop[2]), { location });',
  "      } else if (url === '/echo') {",
  '        const echo = {',
  '          method: request.method,',
  '          body: Buffer.concat(chunks).toString(),',
  '          auth: request.headers.authorization ?? null,',
  "          type: request.headers['content-type'] ?? null,",
  '        };',
  "        response.writeHead(200, { 'content-type': 'application/json' });",
  '        response.end(JSON.stringify(echo));',
  '        return;',
  "      } else if (url === '/form') {",
  "        response.writeHead(200, { 'content-type': 'text/html' });",
  '        response.end(',
  '          \'<form method="post" action="/r/302"><input name="a" value="b"></form>\' +',
  "            '<script>document.forms[0].submit()</script>'",
  '        );',
  '        return;',
  '      }',
  "      response.end('ok');",
  '    });',
  '  });',
  "  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));",
  '  server.unref();',
  '  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;',
  '}',
  '/** A local UDP listener that counts the packets it receives. */',
  'export async function udpListener(): Promise<{ port: number; packets: () => number }> {',
  '  let packets = 0;',
  "  const socket = createSocket('udp4');",
  "  socket.on('message', () => {",
  '    packets += 1;',
  '  });',
  "  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));",
  '  socket.unref();',
  '  return { port: socket.address().port, packets: () => packets };',
  '}',
].join('\n');

/** Imports of an added-project spec: Playwright names and the probe. */
const header = (names: string): string =>
  [
    `import { ${names} } from '@playwright/test';`,
    "import { expectBlocked, expectRefused, REFUSED, blackhole, localServer, TEST_NET, udpListener } from '../probe';",
  ].join('\n');

/** A runtime group: where its specs run, and the specs by path. */
export interface RuntimeGroup {
  /**
   * `added-projects`: three projects added to each isolated config, specs
   * under `test/` (`probe.ts` beside them). `site-copy`: a temporary copy
   * of the site config and its `e2e` helpers, where the copy's own config
   * and paths are the approved ones, specs under `e2e/`.
   */
  readonly run: 'added-projects' | 'site-copy';
  /** Projects to run in a site copy. */
  readonly projects?: readonly string[];
  readonly specs: Readonly<Record<string, string>>;
}

/** Statuses of the redirect tests. */
const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

/**
 * One test per redirect status and method: the Fetch standard's rules for
 * method, body, body headers and Authorization.
 *
 * @returns Spec lines.
 */
function redirectTests(): string[] {
  return REDIRECT_STATUSES.flatMap((status) =>
    ['GET', 'POST'].flatMap((method) => {
      const toGet = method === 'POST' && status <= 303;
      return [
        `test('${status} after ${method}', async ({ request }) => {`,
        '  const local = await localServer();',
        `  const response = await request.fetch(\`\${local}/r/${status}\`, {`,
        `    method: '${method}',`,
        "    headers: { authorization: 'Bearer t', 'content-type': 'text/plain' },",
        method === 'POST' ? "    data: 'payload'," : '',
        '  });',
        '  const echo = await response.json();',
        `  expect(echo.method).toBe('${toGet ? 'GET' : method}');`,
        `  expect(echo.body).toBe('${method === 'POST' && !toGet ? 'payload' : ''}');`,
        `  expect(echo.type).toBe(${toGet ? 'null' : "'text/plain'"});`,
        "  expect(echo.auth).toBe('Bearer t');",
        '});',
      ].filter(Boolean);
    })
  );
}

/** Runtime samples by group; an added-projects group runs once per isolated config. */
export const RUNTIME_BYPASS_GROUPS: Readonly<Record<string, RuntimeGroup>> = {
  pages: {
    run: 'added-projects',
    specs: {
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
  },
  // Projects that take the approved projects' names (review of #1529, item 1).
  forged: {
    run: 'added-projects',
    specs: {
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
  },
  launch: {
    run: 'added-projects',
    specs: {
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
    },
  },
  // Launch options and Playwright internals; split from `launch` so neither
  // child run starts too many browsers on a loaded machine.
  'launch-options': {
    run: 'added-projects',
    specs: {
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
      // Review of #1529 round 3, item 1.
      'added/default-args.spec.ts': [
        header('chromium, test'),
        "test('ignoreDefaultArgs: true', async () => {",
        '  await expectRefused(() => chromium.launch({ ignoreDefaultArgs: true }));',
        '});',
        "test('ignoreDefaultArgs naming the enforced switches', async () => {",
        '  await expectRefused(() =>',
        "    chromium.launch({ ignoreDefaultArgs: ['--no-proxy-server', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] })",
        '  );',
        '});',
        "test('an executablePath that is not Playwright own', async () => {",
        "  await expectRefused(() => chromium.launch({ executablePath: '/bin/sh' }));",
        '});',
      ].join('\n'),
      'added/inherited-default-args.spec.ts': [
        header('chromium, test'),
        "test.use({ launchOptions: { ignoreDefaultArgs: ['--no-proxy-server'] } });",
        "test('ignoreDefaultArgs inherited from test.use', async () => {",
        '  await expectRefused(() => chromium.launch());',
        '});',
      ].join('\n'),
    },
  },
  // Review of #1529 round 4, items 1 and 2: options that change the network path.
  options: {
    run: 'added-projects',
    specs: {
      'added/client-certificates.spec.ts': [
        header('chromium, request as apiRequest, test'),
        "const certificates = [{ origin: 'https://127.0.0.1:1', cert: Buffer.from('x'), key: Buffer.from('x') }];",
        "test('context clientCertificates', async ({ browser }) => {",
        '  await expectRefused(() => browser.newContext({ clientCertificates: certificates }));',
        '});',
        "test('page clientCertificates', async ({ browser }) => {",
        '  await expectRefused(() => browser.newPage({ clientCertificates: certificates }));',
        '});',
        "test('persistent context clientCertificates', async () => {",
        "  await expectRefused(() => chromium.launchPersistentContext('', { clientCertificates: certificates }));",
        '});',
        "test('request context clientCertificates', async () => {",
        '  await expectRefused(() => apiRequest.newContext({ clientCertificates: certificates }));',
        '});',
        "test('an installed browser channel', async () => {",
        "  await expectRefused(() => chromium.launch({ channel: 'chrome' }));",
        '});',
        "test('an environment for the browser', async () => {",
        '  await expectRefused(() => chromium.launch({ env: {} }));',
        '});',
        "test('an option that is not classified', async ({ browser }) => {",
        '  // @ts-expect-error: not a Playwright option',
        '  await expectRefused(() => browser.newContext({ notAnOption: true }));',
        '});',
      ].join('\n'),
      'added/inherited-client-certificates.spec.ts': [
        header('expect, test'),
        "test.use({ clientCertificates: [{ origin: 'https://127.0.0.1:1', cert: Buffer.from('x'), key: Buffer.from('x') }] });",
        "let outcome = 'not run';",
        'test.beforeAll(async ({ browser }) => {',
        "  outcome = await browser.newPage().then(() => 'opened', (error: Error) => error.message);",
        '});',
        "test('test.use clientCertificates reach a page opened in beforeAll', () => {",
        '  expect(outcome).toMatch(REFUSED);',
        '});',
      ].join('\n'),
    },
  },
  // Review of #1529 round 3, item 4: STUN to an IP address skips the resolver.
  webrtc: {
    run: 'added-projects',
    specs: {
      'added/webrtc.spec.ts': [
        header('expect, test'),
        "test('WebRTC sends no STUN packet to an IP address', async ({ page }) => {",
        '  const listener = await udpListener();',
        '  await page.evaluate(async (port) => {',
        '    const connection = new RTCPeerConnection({ iceServers: [{ urls: `stun:127.0.0.1:${port}` }] });',
        "    connection.createDataChannel('probe');",
        '    await connection.setLocalDescription(await connection.createOffer());',
        '    await new Promise((resolve) => setTimeout(resolve, 1500));',
        '    connection.close();',
        '  }, listener.port);',
        '  expect(listener.packets()).toBe(0);',
        '});',
      ].join('\n'),
    },
  },
  // Review of #1529, item 2. The proxy accepts and never answers.
  proxy: {
    run: 'added-projects',
    specs: {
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
  },
  // Review of #1529, item 4.
  requests: {
    run: 'added-projects',
    specs: {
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
      // Review of #1529 round 5, item 1: a scheme without slashes.
      "test('a scheme without slashes and no base URL', async () => {",
      '  const api = await apiRequest.newContext({ baseURL: undefined });',
      "  await expectRefused(() => api.get('http:203.0.113.1/', { timeout: 2000 }));",
      "  await expectRefused(() => api.get('HTTP:/203.0.113.1/', { timeout: 2000 }));",
      '  await api.dispose();',
      '});',
      "test('a scheme without slashes against the http base URL', async ({ request }) => {",
      "  await expectRefused(() => request.get('https:203.0.113.1/', { timeout: 2000 }));",
      "  await expectRefused(() => request.get('http:203.0.113.1/', { timeout: 2000 }));",
      '});',
      // Review of #1529 round 4, item 3.
      "test('a relative URL with a tab that the parser turns into another host', async ({ request }) => {",
      "  await expectRefused(() => request.get('/\\t/203.0.113.1/', { timeout: 2000 }));",
      '});',
    ].join('\n'),
      // Review of #1529 round 3, item 5.
      'added/redirects.spec.ts': [
        header('expect, test'),
        ...redirectTests(),
        "test('a cross-origin redirect drops Authorization', async ({ request }) => {",
        '  const local = await localServer();',
        "  const response = await request.get(`${local}/x/307`, { headers: { authorization: 'Bearer t' } });",
        '  expect((await response.json()).auth).toBeNull();',
        '});',
        "test('route.fetch() follows a 302 after a form POST as a GET', async ({ page }) => {",
        '  const local = await localServer();',
        '  await page.route(`${local}/r/302`, async (route) => route.fulfill({ response: await route.fetch() }));',
        '  await page.goto(`${local}/form`);',
        "  await expect(page.locator('body')).toContainText('\"method\":\"GET\"');",
        '});',
      ].join('\n'),
    },
  },
  // Review of #1529 round 3, item 2: a spec that rewrites test.info().
  identity: {
    run: 'site-copy',
    projects: ['chromium'],
    specs: {
      'e2e/forge.spec.ts': [
        "import { dirname, join } from 'node:path';",
        "import { chromium } from '@playwright/test';",
        "import { test } from './fixtures';",
        "import { expectBlocked, expectRefused, TEST_NET } from './probe';",
        "test('a test that rewrites test.info() gets no exception', async ({ page }) => {",
        '  const info = test.info();',
        "  info.project.name = 'external';",
        "  Object.assign(info, { file: join(dirname(info.file), 'stackblitz.spec.ts') });",
        "  info.tags.push('@visual');",
        '  const own = await chromium.launch({ args: [] });',
        '  await expectBlocked(await own.newPage());',
        '  await own.close();',
        '  await expectRefused(() => page.request.get(TEST_NET, { timeout: 2000 }));',
        '});',
      ].join('\n'),
    },
  },
  // Review of #1529 round 3, item 3: hooks and copies of an approved file.
  hooks: {
    run: 'site-copy',
    projects: ['chromium', 'external'],
    specs: {
      'e2e/stackblitz.spec.ts': [
        "import { expect, test } from './fixtures';",
        "import { REFUSED } from './probe';",
        "test('the approved test launches the unisolated browser', async ({ page }) => {",
        "  await page.setContent('<p>approved</p>');",
        '});',
        "test.describe('a hook after it', () => {",
        "  let outcome = 'not run';",
        '  test.beforeAll(async ({ browser }) => {',
        "    outcome = await browser.newContext().then(() => 'created', (error: Error) => error.message);",
        '  });',
        "  test('could not use the unisolated browser', () => {",
        '    expect(outcome).toMatch(REFUSED);',
        '  });',
        '});',
      ].join('\n'),
      'e2e/sub/stackblitz.spec.ts': [
        "import { test } from '../fixtures';",
        "import { expectBlocked } from '../probe';",
        "test('a copy of an approved file runs isolated', async ({ browser }) => {",
        '  const own = await browser.newPage();',
        '  await expectBlocked(own);',
        '  await own.close();',
        '});',
      ].join('\n'),
    },
  },
};

/**
 * Number of tests in a group, counted from the specs themselves.
 *
 * @param group - Group name in `RUNTIME_BYPASS_GROUPS`.
 * @returns How many tests the group's specs define.
 */
export function runtimeBypassTests(group: string): number {
  return Object.values(RUNTIME_BYPASS_GROUPS[group]?.specs ?? {}).reduce(
    (count, source) => count + (source.match(/^\s*test\(/gm)?.length ?? 0),
    0
  );
}

/**
 * A child spec that passes and then blocks its worker in an exit handler
 * for 12 s (without using CPU), for the test that a hang at shutdown fails
 * the child run (review of #1529 round 4, item 4).
 */
export const SHUTDOWN_HANG_SPECS: Readonly<Record<string, string>> = {
  'added/exit-hang.spec.ts': [
    "import { test } from '@playwright/test';",
    "process.on('exit', () => {",
    '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12_000);',
    '});',
    "test('passes, then its worker blocks while exiting', () => {});",
  ].join('\n'),
};

/**
 * A child spec that finishes its tests at about 21 s and then blocks its
 * worker in an exit handler, inside the window where an earlier hard stop
 * could cut the exit budget short (review of #1529 round 5, item 3).
 */
export const SLOW_THEN_EXIT_HANG_SPECS: Readonly<Record<string, string>> = {
  'added/slow-exit-hang.spec.ts': [
    "import { test } from '@playwright/test';",
    "process.on('exit', () => {",
    '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12_000);',
    '});',
    "test('passes after 19 s, then its worker blocks while exiting', async () => {",
    '  test.setTimeout(30_000);',
    '  await new Promise((resolve) => setTimeout(resolve, 19_000));',
    '});',
  ].join('\n'),
};

/**
 * A child spec that finishes cleanly at about 32 s and exits at once: slow
 * but within the finish budget, so it must pass (review of #1529 round 5,
 * item 3).
 */
export const SLOW_CLEAN_SPECS: Readonly<Record<string, string>> = {
  'added/slow-clean.spec.ts': [
    "import { test } from '@playwright/test';",
    "test('passes after 30 s and exits at once', async () => {",
    '  test.setTimeout(40_000);',
    '  await new Promise((resolve) => setTimeout(resolve, 30_000));',
    '});',
  ].join('\n'),
};
