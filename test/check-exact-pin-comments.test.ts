import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';

const scriptPath = join(__dirname, '../scripts/ci/check-exact-pin-comments.sh');
const SHA = '5f6978faf089d4d20b00c7766989d076bb2fc7f1';

function runCheck(root?: string): { status: number | null; output: string } {
  const result = spawnSync('bash', root ? [scriptPath, root] : [scriptPath], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe('check-exact-pin-comments.sh', () => {
  const tempDirs: string[] = [];

  function fixture(usesLine: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'pin-comments-'));
    tempDirs.push(dir);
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
    const dir = fixture(`peter-evans/create-pull-request@${SHA} # v8`);
    const { status, output } = runCheck(dir);
    expect(status).toBe(1);
    expect(output).toContain(`ci.yml:4:      - uses: peter-evans/create-pull-request@${SHA} # v8`);
  });

  test('passes on an exact version comment', () => {
    const dir = fixture(`peter-evans/create-pull-request@${SHA} # v8.1.1`);
    const { status, output } = runCheck(dir);
    expect(output).toContain('All SHA pin comments name an exact version');
    expect(status).toBe(0);
  });
});
