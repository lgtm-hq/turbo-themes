import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

// Each install root owns its lockfile; workspace overrides cannot protect tools/docs.
const installRoots = ['.', 'tools/docs'];

function expectMinimatchOverride({
  manifestPath,
  resolvedVersion,
}: {
  manifestPath: string;
  resolvedVersion: string;
}): void {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  expect(resolvedVersion).toBe(manifest.overrides.minimatch);
}

function lockedVersions(root: string, name: string): string[] {
  const lock = readFileSync(resolve(root, 'bun.lock'), 'utf8');
  return [...lock.matchAll(/\["([^"@]+)@([^"]+)"/g)]
    .filter((match) => match[1] === name)
    .map((match) => {
      expect(match[2], 'security locks must use stable exact versions').toMatch(/^\d+\.\d+\.\d+$/);
      return match[2];
    });
}

describe('security-sensitive glob dependencies', () => {
  it('follows a manifest override bump while rejecting a stale nested install', () => {
    const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'minimatch-intent-'));
    const manifestPath = join(root, 'package.json');
    try {
      writeFileSync(manifestPath, JSON.stringify({ overrides: { minimatch: '11.0.9' } }));
      expectMinimatchOverride({ manifestPath, resolvedVersion: '11.0.9' });

      writeFileSync(manifestPath, JSON.stringify({ overrides: { minimatch: '11.0.10' } }));
      expect(() => expectMinimatchOverride({ manifestPath, resolvedVersion: '11.0.9' })).toThrow();
      expectMinimatchOverride({ manifestPath, resolvedVersion: '11.0.10' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(installRoots)('%s contains no minimatch affected by GHSA-g3hv-75wg-m249', (root) => {
    const versions = lockedVersions(root, 'minimatch');
    expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) {
      const [major, minor, patch] = version.split('.').map(Number);
      // GHSA-3924-r96c-gp9w raises the earlier minimatch advisory's fixed floor.
      expect(major > 11 || (major === 11 && (minor > 0 || patch >= 10)), version).toBe(true);
    }
  });

  it('contains no glob affected by GHSA-3g3m-2fjr-6pw4', () => {
    const versions = lockedVersions('.', 'glob');
    expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) {
      const [major, minor, patch] = version.split('.').map(Number);
      // The owner-approved GHSA-c6wh-w8c3-cv3g exception covers only 7.2.3.
      // Modern glob must meet the fixed floor even while that exception exists.
      expect(version === '7.2.3' || major > 14 || (major === 14 && (minor > 0 || patch >= 6)), version).toBe(true);
    }
  });

  it('limits the legacy glob exception to the inspected Lighthouse cleanup dependency path', () => {
    interface LockedPackage {
      dependencies?: Record<string, string>;
    }
    const lock = load(readFileSync(resolve('bun.lock'), 'utf8')) as {
      packages: Record<string, [string, string?, LockedPackage?]>;
    };
    const entries = Object.entries(lock.packages);
    expect(entries.filter(([, [spec]]) => spec === 'glob@7.2.3').map(([key]) => key)).toEqual(['rimraf/glob']);
    expect(entries.filter(([, [, , meta]]) => meta?.dependencies?.rimraf === '^3.0.2').map(([key]) => key)).toEqual([
      'chrome-launcher',
    ]);
    expect(entries.filter(([, [, , meta]]) => meta?.dependencies?.['chrome-launcher'] === '^0.13.4').map(([key]) => key)).toEqual([
      '@lhci/cli',
    ]);
  });

  it('the actual legacy launcher cleans its literal profile path without an ignore or root policy', async () => {
    const require = createRequire(import.meta.url);
    const lhciRequire = createRequire(require.resolve('@lhci/cli/package.json'));
    const launcherPath = lhciRequire.resolve('chrome-launcher');
    const launcherRequire = createRequire(launcherPath);
    const { Launcher } = lhciRequire(join(dirname(launcherPath), 'chrome-launcher.js'));
    const rimraf = launcherRequire('rimraf');
    const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'launcher-cleanup-'));
    const profile = join(root, 'profile{7,8}');
    const calls: unknown[][] = [];
    try {
      for (const name of ['profile{7,8}', 'profile7', 'profile8']) {
        mkdirSync(join(root, name));
        writeFileSync(join(root, name, 'keep.txt'), 'profile');
      }
      const launcher = new Launcher({}, {
        rimraf: (...args: [string, () => void]) => {
          calls.push(args);
          return rimraf(...args);
        },
      });
      launcher.userDataDir = profile;
      await launcher.destroyTmp();
      expect(calls).toEqual([[profile, expect.any(Function)]]);
      expect(existsSync(profile)).toBe(false);
      expect(readFileSync(join(root, 'profile7', 'keep.txt'), 'utf8')).toBe('profile');
      expect(readFileSync(join(root, 'profile8', 'keep.txt'), 'utf8')).toBe('profile');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['require', 'import'] as const)(
    'bounds preprocessing inside the actual %s bundle of modern glob',
    async (condition) => {
      const require = createRequire(import.meta.url);
      const sdRequire = createRequire(require.resolve('style-dictionary'));
      const bundledRequire = createRequire(sdRequire.resolve('@bundled-es-modules/glob'));
      const manifestPath = bundledRequire.resolve('glob/package.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const entry = manifest.exports['.'][condition].default;
      const { Glob } =
        condition === 'require'
          ? bundledRequire('glob')
          : await import(pathToFileURL(resolve(dirname(manifestPath), entry)).href);
      // Both default exports embed minimatch; a clean external lock is insufficient.
      // Since minimatch 11.0.5, splitting `**/..` past braceExpandMax rejects the
      // pattern with a RangeError instead of expanding it, so preprocessing stays bounded.
      expect(() => new Glob('**/../a/b/**/../c/d/**/../e/f/x', { braceExpandMax: 4 })).toThrow(
        /too many patterns/
      );
      const bounded = new Glob('**/../a/b/x', { braceExpandMax: 4 });
      expect(bounded.patterns.length).toBeLessThanOrEqual(4);
    }
  );

  it('preserves legacy glob matching and rimraf cleanup with patched minimatch', async () => {
    // Follow the actual LHCI -> chrome-launcher -> rimraf graph, not a system glob.
    const require = createRequire(import.meta.url);
    const lhciRequire = createRequire(require.resolve('@lhci/cli/package.json'));
    const launcherRequire = createRequire(lhciRequire.resolve('chrome-launcher'));
    const rimrafRequire = createRequire(launcherRequire.resolve('rimraf'));
    const glob = rimrafRequire('glob');
    const globRequire = createRequire(rimrafRequire.resolve('glob'));
    expect(rimrafRequire('glob/package.json').version).toBe('7.2.3');
    expectMinimatchOverride({
      manifestPath: resolve('package.json'),
      resolvedVersion: globRequire('minimatch/package.json').version,
    });

    const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'legacy-glob-'));
    try {
      mkdirSync(join(root, 'nested'));
      mkdirSync(join(root, 'skip'));
      for (const name of ['nested/visible.json', 'nested/keep.ts', 'nested/.hidden.json', 'skip/no.json']) {
        writeFileSync(join(root, name), '{}');
      }
      const options = { cwd: root, ignore: ['skip/**'] };
      const expected = ['nested/keep.ts', 'nested/visible.json'];
      expect(glob.sync('**/*.{json,ts}', options)).toEqual(expected);
      const files = await new Promise((accept, reject) => {
        glob('**/*.{json,ts}', options, (error: Error | null, matches: string[]) => {
          if (error) reject(error);
          else accept(matches);
        });
      });
      expect(files).toEqual(expected);
      launcherRequire('rimraf').sync(join(root, '**/visible.json'));
      expect(glob.sync('**/visible.json', { cwd: root })).toEqual([]);
      expect(glob.sync('**/.hidden.json', { cwd: root })).toEqual(['nested/.hidden.json']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
