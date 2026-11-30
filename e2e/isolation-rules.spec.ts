import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from './fixtures';
import { assertTestIsolation, assertWorkerIsolation } from './helpers/browser-isolation-check';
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
 * exceptions' identity check, the real-browser check, URL locality and the
 * `RUN_EXTERNAL` opt-in. The runtime tests that drive real browsers are in
 * `third-party-isolation.spec.ts`.
 */

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const siteConfig = join(repoRoot, 'playwright.config.ts');
const isolated = [`--host-resolver-rules=${ISOLATING_RESOLVER_RULES}`, '--no-proxy-server'];

/**
 * A stand-in browser launched with `args`.
 *
 * @param args - Launch arguments Playwright recorded for it.
 * @returns An object with the shape the check reads.
 */
function browserWith(args: string[]): object {
  return { _options: { args } };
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

  test('the worker and test checks judge how the browser was launched', async () => {
    const plain = browserWith(['--headless']);
    const running = {
      project: { name: 'chromium' },
      config: { configFile: siteConfig },
      file: join(repoRoot, 'e2e', 'home.spec.ts'),
      tags: [],
    };

    await expect(assertWorkerIsolation(plain, 'chromium', siteConfig)).rejects.toThrow(
      /unisolated browser/
    );
    await expect(assertTestIsolation(plain, running)).rejects.toThrow(/without an exception/);
    await expect(assertWorkerIsolation(browserWith(isolated), 'chromium', siteConfig)).resolves.toBe(
      undefined
    );
    await expect(assertTestIsolation(browserWith(isolated), running)).resolves.toBe(undefined);
    await expect(assertWorkerIsolation({}, 'chromium', siteConfig)).rejects.toThrow(
      /^Playwright .*Browser\._options/
    );
  });
});
