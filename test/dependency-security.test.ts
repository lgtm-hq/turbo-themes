import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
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

  it.each(installRoots)('%s keeps glob at the fixed floor', (root) => {
    const versions = lockedVersions(root, 'glob');
    if (root === '.') expect(versions.length).toBeGreaterThan(0);
    for (const version of versions) {
      const [major, minor, patch] = version.split('.').map(Number);
      expect(major > 14 || (major === 14 && (minor > 0 || patch >= 6)), version).toBe(true);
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
});
