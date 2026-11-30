import { describe, expect, test } from 'vitest';
import type { RunResult } from './helpers/release-sandbox';
import {
  advanceMain,
  generateBump,
  ghLog,
  git,
  NEXT,
  other,
  outputs,
  publish,
  readSandbox,
  runner,
  runScript,
  SUITE,
  useReleaseSandbox,
  VERIFY_PUBLISHED,
} from './helpers/release-sandbox';

// verify-published-version-pr.sh (#1227): recheck a published version PR
// against current main and tags before review and auto-merge.
useReleaseSandbox();

describe('verify-published-version-pr.sh', SUITE, () => {
  function verify(base: string): RunResult {
    return runScript(VERIFY_PUBLISHED, runner, {
      NEXT_VERSION: NEXT,
      PR_NUMBER: '7',
      EXPECTED_BASE_SHA: base,
    });
  }

  function prJson(): { autoMergeRequest: unknown } {
    return JSON.parse(readSandbox('gh/pr-7.json'));
  }

  test('ready when the PR is on the validated base, which is still main', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    publish(base);

    const result = verify(base);

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ own: 'true', closed: 'false', stale: 'false', ready: 'true' });
    expect(ghLog()).not.toMatch(/pr (close|merge)/);
  });

  test('matching parent, tag lands after publication: closed', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    publish(base);
    git(other, 'tag', `v${NEXT}`, base);
    git(other, 'push', '--quiet', 'origin', `refs/tags/v${NEXT}`);

    const result = verify(base);

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ closed: 'true', ready: 'false' });
    expect(outputs().detail).toContain(`tag v${NEXT} already exists`);
    expect(ghLog()).toMatch(/^gh pr close 7 --repo example\/repo --comment .*#1227/m);
  });

  test('matching parent, release merge lands after publication: closed', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    publish(base);
    advanceMain(`chore(release): version ${NEXT}`, { VERSION: `${NEXT}\n` });

    const result = verify(base);

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ closed: 'true', ready: 'false' });
    expect(outputs().detail).toContain(`main already carries VERSION ${NEXT}`);
  });

  test('matching parent, ordinary change lands after publication: stale, auto-merge turned off', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    publish(base, { autoMerge: true });
    advanceMain('fix: after publish', { 'src.txt': 'five\n' });

    const result = verify(base);

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ closed: 'false', stale: 'true', ready: 'false' });
    expect(ghLog()).toContain('gh pr merge 7 --repo example/repo --disable-auto');
    expect(prJson().autoMergeRequest).toBeNull();
    expect(outputs().detail).toContain('Auto-merge was turned off');
  });

  test('stale PR without auto-merge: nothing to turn off', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    const moved = advanceMain('fix: raced', { 'src.txt': 'six\n' });
    publish(moved);

    const result = verify(base);

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ closed: 'false', stale: 'true', ready: 'false' });
    expect(ghLog()).not.toContain('pr merge');
  });

  test('fails when auto-merge stays on after disabling it', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    publish(base, { autoMerge: true });
    advanceMain('fix: after publish', { 'src.txt': 'seven\n' });

    const result = runScript(VERIFY_PUBLISHED, runner, {
      NEXT_VERSION: NEXT,
      PR_NUMBER: '7',
      EXPECTED_BASE_SHA: base,
      GH_DISABLE_NOOP: '1',
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('still enabled');
  });

  test.each([
    ['another author', { author: 'someone' }, 'author is someone'],
    ['another base', { baseRefName: 'develop' }, 'base is develop'],
    ['another head', { headRefName: 'release/version-9.9.9' }, 'head is release/version-9.9.9'],
    ['a fork', { isCrossRepository: true }, 'another repository'],
  ])('never closes or changes %s, reports it instead', (_label, pr, reason) => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    publish(base, { ...pr, autoMerge: true });
    advanceMain(`chore(release): version ${NEXT}`, { VERSION: `${NEXT}\n` });

    const result = verify(base);

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ own: 'false', closed: 'false', ready: 'false' });
    expect(outputs().detail).toContain(reason);
    expect(ghLog()).not.toMatch(/pr (close|merge)/);
  });

  test('fails when the release branch is missing after publication', () => {
    const base = git(runner, 'rev-parse', 'HEAD');

    expect(verify(base).status).toBe(1);
  });
});
