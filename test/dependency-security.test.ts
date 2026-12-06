import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { installedDependencies, type InstalledPackage, type PackageManifest } from './helpers/installed-dependencies';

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

function expectApprovedLegacyConsumers(graph: Map<string, InstalledPackage>, root: string): void {
  const legacy = [...graph.entries()].filter(([, node]) => node.manifest.name === 'glob' && node.manifest.version === '7.2.3');
  if (root !== '.') {
    expect(legacy, 'the Lighthouse exception does not cover the docs install').toEqual([]);
    return;
  }
  expect(legacy).toHaveLength(1);
  const expectConsumers = (file: string, expected: string): string => {
    const consumers = [...graph.get(file)!.consumers];
    const identities = consumers.map((key) => {
      const { name, version } = graph.get(key)!.manifest;
      return `${name}@${version}`;
    }).sort();
    expect(identities, JSON.stringify(identities)).toEqual([expected]);
    return consumers[0];
  };
  const rimraf = expectConsumers(legacy[0][0], 'rimraf@3.0.2');
  const launcher = expectConsumers(rimraf, 'chrome-launcher@0.13.4');
  expectConsumers(launcher, '@lhci/cli@0.16.1');
}

/** A minimal installed tree; no entry points are needed because the graph reads only manifests. */
function legacyFixture(extra: Record<string, string> = {}): string {
  const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'legacy-consumers-'));
  const packages: PackageManifest[] = [
    { name: '@lhci/cli', version: '0.16.1', dependencies: { 'chrome-launcher': '^0.13.4' } },
    { name: 'chrome-launcher', version: '0.13.4', dependencies: { rimraf: '^3.0.2' } },
    { name: 'rimraf', version: '3.0.2', dependencies: { glob: '^7.1.3' } },
    { name: 'glob', version: '7.2.3' },
    { name: 'extra', version: '1.0.0', dependencies: extra },
  ];
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'fixture', version: '1.0.0', devDependencies: { '@lhci/cli': '0.16.1', extra: '1.0.0' },
  }));
  for (const manifest of packages) {
    const dir = join(root, 'node_modules', manifest.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest));
  }
  return root;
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

  it.each(installRoots)('%s keeps glob at the fixed floor except for the approved root-only legacy installation', (root) => {
    const versions = lockedVersions(root, 'glob');
    if (root === '.') expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) {
      const [major, minor, patch] = version.split('.').map(Number);
      // The owner-approved GHSA-c6wh-w8c3-cv3g exception covers only 7.2.3.
      // Modern glob must meet the fixed floor even while that exception exists.
      expect((root === '.' && version === '7.2.3') || major > 14 || (major === 14 && (minor > 0 || patch >= 6)), version).toBe(true);
    }
  });

  it.each(installRoots)('%s limits resolved legacy glob consumers to the inspected Lighthouse path', (root) => {
    expectApprovedLegacyConsumers(installedDependencies(root), root);
  });

  it.each([
    { rimraf: '~3.0.2' },
    { 'chrome-launcher': '0.13.4' },
    { cleanup: 'npm:rimraf@3.0.2' },
  ])('rejects an additional resolved legacy consumer regardless of its range or alias: %j', (dependencies) => {
    const root = legacyFixture(dependencies);
    try {
      if ('cleanup' in dependencies) symlinkSync('rimraf', join(root, 'node_modules/cleanup'));
      expect(() => expectApprovedLegacyConsumers(installedDependencies(root), '.')).toThrow(/extra@1\.0\.0/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('accepts the inspected graph and rejects that same legacy installation in docs', () => {
    const root = legacyFixture();
    try {
      const graph = installedDependencies(root);
      expectApprovedLegacyConsumers(graph, '.');
      expect(() => expectApprovedLegacyConsumers(graph, 'tools/docs')).toThrow(/exception does not cover the docs install/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
