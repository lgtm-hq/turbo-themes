import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from './fixtures';
import { isChildReport, resolveRepoImports } from './helpers/added-project-run';
import { assertTestIsolation } from './helpers/browser-isolation-check';
import { REPO_IMPORT_SAMPLE } from './helpers/runtime-bypass-samples';
import {
  ISOLATING_RESOLVER_RULES,
  isIsolatingArgs,
  isLocalUrl,
  isolatingArgs,
} from './helpers/isolated-browser';
import {
  BASELINE_PROJECT,
  BASELINES_KEEP_NETWORK,
  isExternalRun,
  unisolatedException,
} from './helpers/unisolated-projects';

/**
 * Unit tests of the isolation rules (#1516): switch parsing, the
 * exceptions' identity check, the browser check, URL locality, the
 * `RUN_EXTERNAL` opt-in and the child runs' import specifiers. The runtime tests that drive real browsers are in
 * `third-party-isolation.spec.ts`.
 */

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const siteConfig = join(repoRoot, 'playwright.config.ts');
const isolated = isolatingArgs([]);

/**
 * A stand-in browser launched with `options`.
 *
 * @param options - Launch options Playwright recorded for it.
 * @returns An object with the shape the check reads.
 */
function browserWith(options: Record<string, unknown>): object {
  return { _options: options };
}

test.describe('Isolation rules @smoke @a11y', () => {
  test('the last resolver switch wins in any spelling', () => {
    const remapped = [...isolated, '-host-resolver-rules=MAP * 127.0.0.1:1'];
    const upper = [...isolated, '--HOST-RESOLVER-RULES=MAP * 127.0.0.1:1'];

    expect(isIsolatingArgs(isolated)).toBe(true);
    expect(isIsolatingArgs(remapped)).toBe(false);
    expect(isIsolatingArgs(upper)).toBe(false);
    expect(isIsolatingArgs(isolatingArgs(remapped))).toBe(true);
    expect(isolatingArgs(remapped).filter((arg) => /host-resolver/i.test(arg))).toEqual([
      `--host-resolver-rules=${ISOLATING_RESOLVER_RULES}`,
    ]);
  });

  test('a proxy switch in any spelling is not isolated, and is dropped', () => {
    for (const proxy of ['--proxy-server=http://127.0.0.1:1', '-proxy-pac-url=x', '--proxy-auto-detect']) {
      expect(isIsolatingArgs([...isolated, proxy]), proxy).toBe(false);
      expect(isolatingArgs([...isolated, proxy]), proxy).not.toContain(proxy);
    }
    expect(isIsolatingArgs([`--host-resolver-rules=${ISOLATING_RESOLVER_RULES}`])).toBe(false);
  });

  test('WebRTC must send no unproxied UDP, and a caller policy is replaced', () => {
    const relaxed = [...isolated, '-force-webrtc-ip-handling-policy=default'];

    expect(isolated).toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    expect(isIsolatingArgs(isolated.filter((arg) => !arg.includes('webrtc')))).toBe(false);
    expect(isIsolatingArgs(relaxed)).toBe(false);
    expect(isolatingArgs(relaxed)).not.toContain('-force-webrtc-ip-handling-policy=default');
    expect(isIsolatingArgs(isolatingArgs(relaxed))).toBe(true);
  });

  test('loopback mappings survive only ahead of the isolating rules', () => {
    const mapped = isolatingArgs(isolated, [{ host: 'fonts.gstatic.com', port: 9 }]);

    expect(isIsolatingArgs(mapped)).toBe(true);
    expect(mapped.join(' ')).toContain('MAP fonts.gstatic.com 127.0.0.1:9, MAP * ~NOTFOUND');
    expect(() => isolatingArgs([], [{ host: '*', port: 9 }])).toThrow(/invalid loopback mapping/);
  });

  test('only local URLs pass', () => {
    expect(isLocalUrl('http://localhost:4173/a')).toBe(true);
    expect(isLocalUrl('http://127.0.0.1:1/')).toBe(true);
    expect(isLocalUrl('/relative')).toBe(true);
    expect(isLocalUrl('http://203.0.113.1/')).toBe(false);
    expect(isLocalUrl('//203.0.113.1/')).toBe(false);
    expect(isLocalUrl('http://localhost.example/')).toBe(false);
    expect(isLocalUrl('file:///etc/hosts')).toBe(false);
  });

  test('a scheme without slashes is judged as the absolute URL it becomes', () => {
    for (const url of [
      'http:203.0.113.1/',
      'http:/203.0.113.1',
      'HTTP:203.0.113.1',
      'https:203.0.113.1',
      ' http:203.0.113.1',
      'ht\ttp:203.0.113.1',
      'http:\\\\203.0.113.1',
    ]) {
      expect(isLocalUrl(url), JSON.stringify(url)).toBe(false);
    }
    expect(isLocalUrl('http:localhost:4173/a')).toBe(true);
  });

  test('a malformed child report is rejected, not thrown on', () => {
    const malformed = [
      { suites: [null], errors: [7] },
      { suites: [{ specs: [{ title: 'x', tests: [{ results: [null] }] }] }] },
      { stats: { expected: '1', unexpected: 0, flaky: 0, skipped: 0 } },
      { suites: [{ suites: [{ specs: [{ title: 1, tests: [] }] }] }] },
      // An array where an object belongs: it has none of the fields, so it
      // must not pass as an empty suite, spec, result or error.
      [],
      { suites: [[]] },
      { suites: [{ suites: [[]] }] },
      { suites: [{ specs: [[]] }] },
      { suites: [{ specs: [{ title: 'x', tests: [{ results: [[]] }] }] }] },
      { errors: [[]] },
      { stats: [] },
    ];
    for (const report of malformed) expect(isChildReport(report), JSON.stringify(report)).toBe(false);
    const valid = {
      stats: { expected: 1, unexpected: 0, flaky: 0, skipped: 0 },
      suites: [{ specs: [{ title: 'x', tests: [{ results: [{ status: 'passed' }] }] }] }],
      errors: [{ message: 'm' }],
    };
    expect(isChildReport(valid)).toBe(true);
  });

  test('a relative URL the parser turns into another host is not local', () => {
    // The URL parser removes tabs and line breaks and reads `\\` as `/`.
    for (const url of [
      '/\t/203.0.113.1/',
      '/\n/203.0.113.1/',
      '/\r/203.0.113.1/',
      '\\\\203.0.113.1/',
      '/\\203.0.113.1/',
      '\\/203.0.113.1/',
      '\t/\r\n/203.0.113.1/',
    ]) {
      expect(isLocalUrl(url), JSON.stringify(url)).toBe(false);
    }
    for (const url of ['/path', 'path/to', './a', '../b', '?query=1', '#fragment', '']) {
      expect(isLocalUrl(url), JSON.stringify(url)).toBe(true);
    }
  });

  test('RUN_EXTERNAL opts in only with exactly 1', () => {
    expect(isExternalRun({ RUN_EXTERNAL: '1' })).toBe(true);
    for (const value of ['0', 'true', 'yes', '', undefined]) {
      expect(isExternalRun({ RUN_EXTERNAL: value }), String(value)).toBe(false);
    }
  });

  test('an exception needs the approved project, config, spec path and tag', () => {
    const baseline = {
      project: { name: BASELINE_PROJECT },
      config: { configFile: siteConfig },
      file: join(repoRoot, 'e2e', 'visual-regression.spec.ts'),
      tags: ['@visual'],
    };

    expect(unisolatedException(baseline)).toBe(BASELINES_KEEP_NETWORK ? 'baseline' : undefined);
    for (const forged of [
      { ...baseline, project: { name: 'chromium' } },
      { ...baseline, config: { configFile: join(repoRoot, 'examples', 'playwright.config.ts') } },
      { ...baseline, file: join(repoRoot, 'e2e', 'other', 'visual-regression.spec.ts') },
      { ...baseline, file: join(repoRoot, 'e2e', 'home.spec.ts') },
      { ...baseline, tags: [] },
    ]) {
      expect(unisolatedException(forged), JSON.stringify(forged)).toBeUndefined();
    }
  });

  test('the test check judges how the browser was launched', async () => {
    // Not recorded by the fixtures, so it has no exception.
    const info = { file: join(repoRoot, 'e2e', 'home.spec.ts') };

    await expect(assertTestIsolation(browserWith({ args: ['--headless'] }), info)).rejects.toThrow(
      /without an exception/
    );
    for (const changed of [{ ignoreDefaultArgs: true }, { ignoreDefaultArgs: ['--x'] }, { executablePath: '/bin/sh' }]) {
      await expect(
        assertTestIsolation(browserWith({ args: isolated, ...changed }), info),
        JSON.stringify(changed)
      ).rejects.toThrow(/without an exception/);
    }
    await expect(assertTestIsolation(browserWith({ args: isolated }), info)).resolves.toBe(undefined);
    await expect(assertTestIsolation({}, info)).rejects.toThrow(/^Playwright .*Browser\._options/);
  });

  test('child-run imports of repository files survive backslashes in the path', () => {
    const windowsRoot = 'C:\\work\\turbo-themes';
    const literal = /from (".*");$/.exec(resolveRepoImports(REPO_IMPORT_SAMPLE, windowsRoot))?.[1] ?? '';

    expect(JSON.parse(literal)).toBe(join(windowsRoot, 'e2e', 'fixtures'));
  });
});
