import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { fakeBin, runScript, SCRIPTS, tmp } from './helpers/sbom-release';

const RESOLVE = join(SCRIPTS, 'resolve-release-tag.sh');
describe('resolve-release-tag.sh (issue #1342)', { timeout: 30_000 }, () => {
  // Answers only for the existing tag v1.2.3; anything else is a 404.
  const gh = fakeBin({
    gh: [
      'if [[ "$1" == api && "$2" == "repos/lgtm-hq/turbo-themes/git/ref/tags/v1.2.3" ]]; then',
      '  echo refs/tags/v1.2.3',
      'elif [[ "$1" == api && "$2" == "repos/lgtm-hq/turbo-themes/git/ref/tags/v1.2.5" ]]; then',
      '  echo refs/tags/v1.2.50',
      'else',
      '  echo "gh: Not Found (HTTP 404)" >&2; exit 1',
      'fi',
    ].join('\n'),
  });
  const resolve = (event: string, refType: string, refName: string, input: string, env = {}) =>
    runScript(RESOLVE, [event, refType, refName, input, 'lgtm-hq/turbo-themes'], env, gh);

  test('a pushed existing tag resolves and is written to the step output', () => {
    const out = join(tmp('sbom-out-'), 'out');
    writeFileSync(out, '');
    const result = resolve('push', 'tag', 'v1.2.3', '', { GITHUB_OUTPUT: out });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('v1.2.3');
    expect(readFileSync(out, 'utf8')).toBe('tag=v1.2.3\n');
  });

  test('a dispatched existing tag resolves from the input, not the branch', () => {
    const result = resolve('workflow_dispatch', 'branch', 'main', 'v1.2.3');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('v1.2.3');
  });

  test('a missing dispatch input fails', () => {
    const result = resolve('workflow_dispatch', 'branch', 'main', '');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/needs the tag input/);
  });

  test('a tag that does not exist fails instead of being created', () => {
    const result = resolve('workflow_dispatch', 'branch', 'main', 'v1.2.4');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Tag v1\.2\.4 does not exist/);
  });

  test('an API answer for another ref fails', () => {
    const result = resolve('workflow_dispatch', 'branch', 'main', 'v1.2.5');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/returned refs\/tags\/v1\.2\.50 for tag v1\.2\.5/);
  });

  test('a push of a branch fails', () => {
    expect(resolve('push', 'branch', 'main', '').status).toBe(1);
  });

  test.each([
    ['malformed', 'v1.2'],
    ['prerelease suffix', 'v1.2.3-rc.1'],
    ['leading zero', 'v01.2.3'],
    ['no v', '1.2.3'],
    ['branch name', 'main'],
    ['leading dash', '-v1.2.3'],
    ['option-like', '--help'],
    ['whitespace', 'v1.2.3 '],
    ['newline', 'v1.2.3\nv1.2.4'],
    ['path', 'v1.2.3/../x'],
  ])('a %s tag fails before any API call', (_label, tag) => {
    const result = resolve('workflow_dispatch', 'branch', 'main', tag);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/not a vX\.Y\.Z tag/);
    expect(result.stderr).not.toMatch(/does not exist/);
  });

  test('shell metacharacters in the tag are never executed', () => {
    const dir = tmp('sbom-meta-');
    const marker = join(dir, 'pwned');
    for (const tag of [`v1.2.3$(touch ${marker})`, `v1.2.3\`touch ${marker}\``, `v1.2.3; touch ${marker}`]) {
      const result = resolve('workflow_dispatch', 'branch', 'main', tag);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/not a vX\.Y\.Z tag/);
    }
    expect(existsSync(marker)).toBe(false);
  });
});
