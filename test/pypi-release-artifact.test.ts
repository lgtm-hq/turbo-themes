import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { ROOT } from './helpers/release-version-pr-caller';
// Each case runs bash and python3 several times; allow for a loaded machine.
describe('PyPI release artifact verification (issue #1347)', { timeout: 30_000 }, () => {
  const SEAL = join(ROOT, 'scripts/ci/seal-python-dist.sh');
  const VERIFY = join(ROOT, 'scripts/ci/verify-python-dist.sh');
  const RELEASE_VERSION = join(ROOT, 'scripts/ci/python-release-version.sh');
  // Writes a minimal wheel and sdist; argv: dir, file version, metadata version, summary.
  const MAKE_DIST = [
    'import io, sys, tarfile, zipfile',
    'from pathlib import Path',
    'd, fv, mv, summary = Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]',
    'meta = f"Metadata-Version: 2.4\\nName: turbo-themes\\nVersion: {mv}\\nSummary: {summary}\\n\\n".encode()',
    'with zipfile.ZipFile(d / f"turbo_themes-{fv}-py3-none-any.whl", "w") as z:',
    '    z.writestr(f"turbo_themes-{fv}.dist-info/METADATA", meta)',
    'with tarfile.open(d / f"turbo_themes-{fv}.tar.gz", "w:gz") as t:',
    '    info = tarfile.TarInfo(f"turbo_themes-{fv}/PKG-INFO")',
    '    info.size = len(meta)',
    '    t.addfile(info, io.BytesIO(meta))',
  ].join('\n');
  const run = (script: string, args: string[]) =>
    spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '' } });
  // A `uv build` output directory: the wheel, the sdist and uv's .gitignore.
  const makeDist = (fileVersion: string, metaVersion = fileVersion, summary = 'themes'): string => {
    const dir = mkdtempSync(join(tmpdir(), 'pydist-'));
    const made = spawnSync('python3', ['-I', '-c', MAKE_DIST, dir, fileVersion, metaVersion, summary], {
      encoding: 'utf8',
    });
    expect(made.status, made.stderr).toBe(0);
    writeFileSync(join(dir, '.gitignore'), '*');
    return dir;
  };
  /** Seal like the build job; returns the staged artifact directory and the SHA256SUMS digest. */
  const seal = (dist: string, version: string): { artifact: string; digest: string } => {
    const artifact = `${dist}-artifact`;
    const result = run(SEAL, [dist, artifact, version]);
    expect(result.status, result.stderr).toBe(0);
    const digest = result.stdout.match(/SHA-256 of SHA256SUMS: ([0-9a-f]{64})/)?.[1];
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    return { artifact, digest: digest as string };
  };
  const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
  const WHEEL = 'turbo_themes-1.2.3-py3-none-any.whl';

  test('a sealed artifact holds only the release files and verifies against the tag and build digest', () => {
    const { artifact, digest } = seal(makeDist('1.2.3'), '1.2.3');
    expect(readdirSync(artifact).sort()).toEqual(['SHA256SUMS', WHEEL, 'turbo_themes-1.2.3.tar.gz']);
    const result = run(VERIFY, [artifact, '1.2.3', digest]);
    expect(result.status, result.stderr).toBe(0);
  });

  test('a different artifact than the build job sealed fails, even when self-consistent', () => {
    const { digest } = seal(makeDist('1.2.3'), '1.2.3');
    const planted = seal(makeDist('1.2.3', '1.2.3', 'planted'), '1.2.3');
    expect(planted.digest).not.toBe(digest);
    const result = run(VERIFY, [planted.artifact, '1.2.3', digest]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/the build job reported/);
  });

  test('a file changed after sealing fails its checksum', () => {
    const { artifact, digest } = seal(makeDist('1.2.3'), '1.2.3');
    appendFileSync(join(artifact, WHEEL), 'x');
    expect(run(VERIFY, [artifact, '1.2.3', digest]).status).not.toBe(0);
  });

  test('a checksum manifest that is a symlink fails, even when its content matches', () => {
    const { artifact, digest } = seal(makeDist('1.2.3'), '1.2.3');
    const real = join(artifact, 'SHA256SUMS');
    const moved = `${artifact}-sums`;
    renameSync(real, moved);
    symlinkSync(moved, real);
    const result = run(VERIFY, [artifact, '1.2.3', digest]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/SHA256SUMS is not a regular file/);
  });

  test('the workflow cannot mask a failing tag validator', () => {
    const text = readFileSync(join(ROOT, '.github/workflows/publish-python.yml'), 'utf8');
    // `echo "x=$(cmd)"` succeeds even when cmd fails; the version must be
    // assigned in its own statement so the step stops.
    expect(text).not.toMatch(/echo "version=\$\(/);
    expect(text.match(/version="\$\(\.\/scripts\/ci\/python-release-version\.sh /g)).toHaveLength(2);
  });

  test('an artifact for another version than the tag fails', () => {
    const { artifact, digest } = seal(makeDist('1.2.3'), '1.2.3');
    const result = run(VERIFY, [artifact, '1.2.4', digest]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/exactly the release files for 1\.2\.4/);
  });

  test('metadata naming another version fails sealing and verification', () => {
    const mismatched = makeDist('1.2.3', '9.9.9');
    expect(run(SEAL, [mismatched, `${mismatched}-artifact`, '1.2.3']).status).not.toBe(0);
    // Swap the mismatched wheel into a sealed artifact and rewrite its checksums.
    const { artifact } = seal(makeDist('1.2.3'), '1.2.3');
    writeFileSync(join(artifact, WHEEL), readFileSync(join(mismatched, WHEEL)));
    const sums = readFileSync(join(artifact, 'SHA256SUMS'), 'utf8')
      .split('\n')
      .map((line) => (line.endsWith(`  ${WHEEL}`) ? `${sha256(join(artifact, WHEEL))}  ${WHEEL}` : line))
      .join('\n');
    writeFileSync(join(artifact, 'SHA256SUMS'), sums);
    const result = run(VERIFY, [artifact, '1.2.3', sha256(join(artifact, 'SHA256SUMS'))]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/declares turbo-themes 9\.9\.9/);
  });

  test('an extra file in the artifact fails', () => {
    const { artifact, digest } = seal(makeDist('1.2.3'), '1.2.3');
    writeFileSync(join(artifact, 'extra.whl'), '');
    expect(run(VERIFY, [artifact, '1.2.3', digest]).status).toBe(1);
  });

  test('a build output with another wheel or a missing sdist fails sealing', () => {
    const extra = makeDist('1.2.3');
    writeFileSync(join(extra, 'turbo_themes-1.2.2-py3-none-any.whl'), '');
    expect(run(SEAL, [extra, `${extra}-artifact`, '1.2.3']).status).toBe(1);
    const missing = makeDist('1.2.3');
    rmSync(join(missing, 'turbo_themes-1.2.3.tar.gz'));
    expect(run(SEAL, [missing, `${missing}-artifact`, '1.2.3']).status).toBe(1);
  });

  test('a malformed build digest fails', () => {
    const { artifact } = seal(makeDist('1.2.3'), '1.2.3');
    expect(run(VERIFY, [artifact, '1.2.3', '']).status).toBe(1);
  });

  test.each([
    ['tag', 'v1.2.3', 0, '1.2.3'],
    ['tag', 'v0.44.109', 0, '0.44.109'],
    ['branch', 'main', 1, ''],
    ['branch', 'v1.2.3', 1, ''],
    ['tag', 'latest', 1, ''],
    ['tag', '1.2.3', 1, ''],
  ])('release version from %s %s exits %i', (type, name, status, version) => {
    const result = run(RELEASE_VERSION, [type, name]);
    expect(result.status, result.stderr).toBe(status);
    expect(result.stdout.trim()).toBe(version);
  });
});
