import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';

const scriptPath = join(__dirname, '../scripts/ci/check-exact-pin-comments.sh');
const SHA = '5f6978faf089d4d20b00c7766989d076bb2fc7f1';
const REF = `peter-evans/create-pull-request@${SHA}`;

function runCheck(
  root?: string,
  env?: Record<string, string>,
): { status: number | null; output: string } {
  const result = spawnSync('bash', root ? [scriptPath, root] : [scriptPath], {
    encoding: 'utf8',
    timeout: 15_000,
    env: { ...process.env, ...env },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe('check-exact-pin-comments.sh', () => {
  const tempDirs: string[] = [];

  function emptyDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'pin-comments-'));
    tempDirs.push(dir);
    return dir;
  }

  function fixture(usesLine: string): string {
    const dir = emptyDir();
    mkdirSync(join(dir, '.github/workflows'), { recursive: true });
    writeFileSync(
      join(dir, '.github/workflows/ci.yml'),
      ['jobs:', '  a:', '    steps:', `      - uses: ${usesLine}`, ''].join('\n'),
    );
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('passes for the repository workflows and actions', () => {
    const { status, output } = runCheck();
    expect(output).toContain('All SHA pin comments name an exact version');
    expect(status).toBe(0);
  });

  test('fails on a major-only version comment', () => {
    const dir = fixture(`${REF} # v8`);
    const { status, output } = runCheck(dir);
    expect(status).toBe(1);
    expect(output).toContain(`ci.yml:4:      - uses: ${REF} # v8`);
  });

  test.each([
    ['minor-only', `${REF} # v8.1`],
    ['single-quoted reference', `'${REF}' # v8`],
    ['double-quoted reference', `"${REF}" # v8`],
    ['trailing text', `${REF} # v8 security pin`],
    ['no v prefix', `${REF} # 8`],
    ['no space before the version', `${REF} #v8`],
  ])('fails on a floating comment: %s', (_name, usesLine) => {
    const { status, output } = runCheck(fixture(usesLine));
    expect(output).toContain('Floating version comments on SHA pins');
    expect(status).toBe(1);
  });

  test.each([
    ['plain', `${REF} # v8.1.1`],
    ['quoted reference', `'${REF}' # v8.1.1`],
    ['trailing text', `${REF} # v8.1.1 security pin`],
    ['multi-digit parts', `${REF} # v10.22.4`],
  ])('passes on an exact comment: %s', (_name, usesLine) => {
    const { status, output } = runCheck(fixture(usesLine));
    expect(output).toContain('All SHA pin comments name an exact version');
    expect(status).toBe(0);
  });

  test('fails when there is nothing to scan', () => {
    const { status, output } = runCheck(emptyDir());
    expect(output).toContain('No .github/workflows or .github/actions directory');
    expect(status).toBe(2);
  });

  test('fails when the scan itself errors', () => {
    // A stub grep that exits 2 stands in for any scan error. File permissions
    // would not do: root ignores them, and the Docker test run is root.
    const dir = fixture(`${REF} # v8.1.1`);
    const binDir = emptyDir();
    const stub = join(binDir, 'grep');
    writeFileSync(stub, '#!/bin/sh\necho "grep: simulated scan error" >&2\nexit 2\n');
    chmodSync(stub, 0o755);
    const { status, output } = runCheck(dir, { PATH: `${binDir}:${process.env.PATH ?? ''}` });
    expect(output).toContain('Scan failed (grep exit 2)');
    expect(status).toBe(2);
  });
});
