import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { makeAssets, runScript, SCRIPTS, tmp } from './helpers/sbom-release';

const CHECK = join(SCRIPTS, 'check-sbom-artifact.sh');
describe('check-sbom-artifact.sh (issue #1342)', { timeout: 30_000 }, () => {
  test('exactly the six files pass and print their sha256 manifest', () => {
    const { dir, manifest } = makeAssets();
    const out = join(tmp('sbom-out-'), 'out');
    writeFileSync(out, '');
    const result = runScript(CHECK, [dir], { GITHUB_OUTPUT: out });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(manifest);
    expect(readFileSync(out, 'utf8')).toBe(`manifest=${manifest}\n`);
  });

  test.each([
    ['an extra file', (d: string) => writeFileSync(join(d, 'turbo-themes.tgz'), 'x')],
    ['a hidden file', (d: string) => writeFileSync(join(d, '.sbom.spdx.json'), 'x')],
    ['an unusual name', (d: string) => writeFileSync(join(d, 'sbom.spdx.json\nx'), 'x')],
    ['a nested path', (d: string) => mkdirSync(join(d, 'nested'))],
  ])('%s fails', (_label, mutate) => {
    const { dir } = makeAssets();
    mutate(dir);
    const result = runScript(CHECK, [dir]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Unexpected entry/);
  });

  test('a symlink fails, even to a valid file', () => {
    const { dir } = makeAssets();
    const elsewhere = join(tmp('sbom-elsewhere-'), 'x');
    writeFileSync(elsewhere, 'x');
    const target = join(dir, 'sbom.spdx.json');
    spawnSync('rm', [target]);
    symlinkSync(elsewhere, target);
    const result = runScript(CHECK, [dir]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/sbom\.spdx\.json is a symlink/);
  });

  test('a directory with an expected name fails', () => {
    const { dir } = makeAssets();
    spawnSync('rm', [join(dir, 'sbom.spdx.json.bundle')]);
    mkdirSync(join(dir, 'sbom.spdx.json.bundle'));
    const result = runScript(CHECK, [dir]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/not a regular file/);
  });

  test('a missing file fails', () => {
    const { dir } = makeAssets();
    spawnSync('rm', [join(dir, 'sbom.cyclonedx.xml.bundle')]);
    const result = runScript(CHECK, [dir]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/sbom\.cyclonedx\.xml\.bundle is missing/);
  });

  test('an empty or oversized file fails', () => {
    const empty = makeAssets({ 'sbom.spdx.json': '' });
    expect(runScript(CHECK, [empty.dir]).stderr).toMatch(/sbom\.spdx\.json has 0 bytes/);
    const big = makeAssets();
    truncateSync(join(big.dir, 'sbom.cyclonedx.json'), 64 * 1024 * 1024 + 1);
    const result = runScript(CHECK, [big.dir]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/sbom\.cyclonedx\.json has 67108865 bytes/);
  });

  test('a missing directory fails', () => {
    expect(runScript(CHECK, [join(tmp('sbom-none-'), 'absent')]).status).toBe(1);
  });
});
