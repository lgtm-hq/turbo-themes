import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  advanceMain,
  git,
  NEXT,
  outputs,
  prepare,
  readSandbox,
  runner,
  sandbox,
  SUITE,
  useReleaseSandbox,
  write,
} from './helpers/release-sandbox';

// prepare-version-pr.sh (#1227): compute, regenerate and revalidate as one
// unit, recomputing on the current main when it moves.
useReleaseSandbox();

describe('prepare-version-pr.sh', SUITE, () => {
  test('ordinary case: one attempt, publishes on the checkout', () => {
    const base = git(runner, 'rev-parse', 'HEAD');

    const result = prepare();

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'true', reason: 'ready', attempts: '1', base_sha: base, next_version: NEXT });
  });

  test('stale main during generation: recomputes on the new main and publishes that', () => {
    const result = prepare({ ADVANCE_TIMES: '1' });

    expect(result.status, result.stderr).toBe(0);
    const moved = readSandbox('logs/advance.log').trim();
    expect(outputs()).toMatchObject({ publish: 'true', reason: 'ready', attempts: '2', base_sha: moved });
    expect(git(runner, 'rev-parse', 'HEAD')).toBe(moved);
    // Artifacts were rebuilt as a unit on the new base, not carried over.
    expect(readFileSync(join(runner, 'CHANGELOG.md'), 'utf8')).toContain(`computed on ${moved}`);
    expect(readSandbox('logs/compute.log').trim().split('\n')).toHaveLength(2);
  });

  test('displaced pending run / re-run of an old run: recomputes on the current main', () => {
    // The re-run checks out the old commit; main has since moved twice and the
    // runs for those pushes were displaced from the single pending slot.
    const old = git(runner, 'rev-parse', 'HEAD');
    advanceMain('fix: later one', { 'src.txt': 'two\n' });
    const latest = advanceMain('fix: later two', { 'src.txt': 'three\n', 'bun.lock': 'lock 2\n' });
    expect(git(runner, 'rev-parse', 'HEAD')).toBe(old);

    const result = prepare();

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'true', attempts: '2', base_sha: latest, main_sha: latest });
    expect(readSandbox('logs/install.log')).toBe('installed\n');
  });

  test('main never settles: bounded, ends red with main-unstable, publishes nothing', () => {
    const result = prepare({ ADVANCE_TIMES: '10', MAX_ATTEMPTS: '2' });

    expect(result.status).toBe(1);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'main-unstable', benign_noop: 'false', attempts: '2' });
    expect(readSandbox('github_output')).not.toContain('publish=true');
    expect(result.stdout).toContain('::error title=Version PR not published (main-unstable)::');
  });

  test('change A then release commit M, tag not yet created: A ships in it, no PR', () => {
    const changeA = git(runner, 'rev-parse', 'HEAD');

    const result = prepare({ ADVANCE_TIMES: '1', ADVANCE_RELEASE: NEXT });

    expect(result.status, result.stderr).toBe(0);
    const release = readSandbox('logs/advance.log').trim();
    expect(git(runner, 'merge-base', '--is-ancestor', changeA, release)).toBe('');
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'released-at-tip', benign_noop: 'true', main_sha: release });
    expect(outputs().detail).toContain('not tagged yet');
    expect(outputs().detail).toContain(changeA);
  });

  test('release commit at the tip that is already tagged there: true no-op', () => {
    const result = prepare({ ADVANCE_TIMES: '1', ADVANCE_RELEASE: NEXT, ADVANCE_TAG: '1' });

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'released-at-tip', benign_noop: 'true' });
    expect(outputs().detail).toContain(`already tagged v${NEXT}`);
  });

  test('#1226 pattern: late duplicate release commit whose tag is elsewhere: recomputes, A gets a PR', () => {
    // v1.2.4 shipped at R0; change A lands; a duplicate release commit M for
    // 1.2.4 then merges. Auto-tag skips M (tag exists), the guard skips M's run.
    const r0 = advanceMain(`chore(release): version ${NEXT}`, { VERSION: `${NEXT}\n` }, `v${NEXT}`);
    const changeA = advanceMain('fix: change A', { 'src.txt': 'A\n' });
    git(runner, 'pull', '--quiet', '--ff-only', 'origin', 'main');
    expect(git(runner, 'rev-parse', 'HEAD')).toBe(changeA);

    const result = prepare({ ADVANCE_TIMES: '1', ADVANCE_RELEASE: NEXT });

    expect(result.status, result.stderr).toBe(0);
    const duplicate = readSandbox('logs/advance.log').trim();
    expect(duplicate).not.toBe(r0);
    expect(outputs()).toMatchObject({
      publish: 'true',
      reason: 'ready',
      attempts: '2',
      base_sha: duplicate,
      next_version: '1.2.5',
    });
    expect(result.stdout).toContain(`that tag is on ${r0}; recomputing`);
  });

  test('old re-run after a shipped release and a later change: recomputes, the change gets a PR', () => {
    // Release 1.2.4 ships (tagged), then change B lands; a re-run of an old
    // run displaced B's pending run. It must not stop green on "already tagged".
    const old = git(runner, 'rev-parse', 'HEAD');
    advanceMain(`chore(release): version ${NEXT}`, { VERSION: `${NEXT}\n` }, `v${NEXT}`);
    const changeB = advanceMain('fix: change B', { 'src.txt': 'B\n' });
    expect(git(runner, 'rev-parse', 'HEAD')).toBe(old);

    const result = prepare();

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'true', reason: 'ready', base_sha: changeB, next_version: '1.2.5', attempts: '2' });
  });

  test('ambiguous release: untagged R, change A, duplicate release M at the tip: ends red', () => {
    advanceMain(`chore(release): version ${NEXT}`, { VERSION: `${NEXT}\n` });
    const changeA = advanceMain('fix: change A', { 'src.txt': 'A\n' });
    git(runner, 'pull', '--quiet', '--ff-only', 'origin', 'main');
    expect(git(runner, 'rev-parse', 'HEAD')).toBe(changeA);

    const result = prepare({ ADVANCE_TIMES: '1', ADVANCE_RELEASE: NEXT });

    expect(result.status).toBe(1);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'release-ambiguous', benign_noop: 'false' });
    expect(outputs().detail).toContain(changeA);
    expect(result.stdout).toContain('::error title=Version PR not published (release-ambiguous)::');
  });

  test('moving to a new main removes old build output but keeps dependencies when the lock is unchanged', () => {
    mkdirSync(join(runner, 'node_modules'));
    write(join(runner, 'node_modules'), 'marker', 'installed\n');
    mkdirSync(join(runner, 'dist'));
    write(join(runner, 'dist'), 'stale-from-old-base', 'x\n');

    const result = prepare({ ADVANCE_TIMES: '1' });

    expect(result.status, result.stderr).toBe(0);
    const [first, second] = readSandbox('logs/regenerate.log').trim().split('\n');
    expect(first).toContain('stale-from-old-base');
    expect(second).not.toContain('stale-from-old-base');
    expect(second).not.toMatch(/built-/);
    expect(second).toContain('marker=yes');
    expect(readSandbox('logs/install.log')).toBe('');
  });

  test('moving to a new main with a changed lockfile removes dependencies and reinstalls', () => {
    mkdirSync(join(runner, 'node_modules'));
    write(join(runner, 'node_modules'), 'marker', 'installed\n');

    const result = prepare({ ADVANCE_TIMES: '1', ADVANCE_LOCK: '1' });

    expect(result.status, result.stderr).toBe(0);
    const [, second] = readSandbox('logs/regenerate.log').trim().split('\n');
    expect(second).toContain('marker=no');
    expect(readSandbox('logs/install.log')).toBe('installed\n');
  });

  test('change A then release commit M for an older version: no PR, A ships with M', () => {
    const changeA = git(runner, 'rev-parse', 'HEAD');

    // A is a feature (1.3.0); M releases 1.2.4, built before A merged.
    const result = prepare({ ADVANCE_TIMES: '1', ADVANCE_RELEASE: NEXT, STUB_MINOR: '1' });

    expect(result.status, result.stderr).toBe(0);
    const release = readSandbox('logs/advance.log').trim();
    expect(outputs()).toMatchObject({
      publish: 'false',
      reason: 'released-at-tip',
      benign_noop: 'true',
      next_version: NEXT,
      main_sha: release,
    });
    expect(outputs().detail).toContain(changeA);
    // Recomputing on a release commit would re-bump already shipped commits.
    expect(readSandbox('logs/compute.log').trim().split('\n')).toEqual([changeA]);
  });

  test('no bump needed while main is unchanged', () => {
    const result = prepare({ STUB_NO_BUMP: '1' });

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ bump_needed: 'false', attempts: '1' });
    expect(outputs().publish).toBeUndefined();
  });

  test('stops red when revalidation cannot read the remote', () => {
    git(runner, 'remote', 'set-url', 'origin', join(sandbox, 'missing.git'));

    const result = prepare();

    expect(result.status).not.toBe(0);
    expect(outputs().publish).toBeUndefined();
  });
});
