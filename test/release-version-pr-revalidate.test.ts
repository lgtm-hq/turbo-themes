import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  advanceMain,
  BRANCH,
  generateBump,
  ghLog,
  git,
  NEXT,
  other,
  outputs,
  publish,
  revalidate,
  runner,
  sandbox,
  setPrs,
  SUITE,
  useReleaseSandbox,
  write,
} from './helpers/release-sandbox';

// revalidate-version-pr.sh (#1227): publish only when the computation
// still matches the remote main, tags and open version PR.
useReleaseSandbox();

describe('revalidate-version-pr.sh', SUITE, () => {
  test('ordinary case: publishes, and a repeat run opens no second PR', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();

    let opened = 0;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = revalidate();
      expect(result.status, result.stderr).toBe(0);
      if (outputs().publish === 'true') {
        publish(base);
        opened += 1;
      }
    }

    expect(opened).toBe(1);
    expect(outputs()).toMatchObject({
      publish: 'false',
      reason: 'equivalent-pr-open',
      existing_pr: '7',
      equivalent_pr: '7',
      benign_noop: 'true',
    });
    expect(ghLog()).not.toContain('pr close');
  });

  test('PR_LOOKUP=false stops before gh and outputs the candidate tree', () => {
    generateBump();

    const result = revalidate({ PR_LOOKUP: 'false' });

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'true', reason: 'ready' });
    expect(outputs().candidate_tree).toMatch(/^[0-9a-f]{40}$/);
    expect(ghLog()).toBe('');
  });

  test('token step: an equivalent PR is matched by the tree id from the build step', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    expect(revalidate({ PR_LOOKUP: 'false' }).status).toBe(0);
    const tree = outputs().candidate_tree ?? '';
    expect(tree).toMatch(/^[0-9a-f]{40}$/);
    publish(base, { number: 42 });
    // Whatever the working tree holds now, the given tree id decides.
    write(runner, 'artifact.js', 'tampered\n');

    const result = revalidate({ CANDIDATE_TREE: tree, EXPECTED_BASE_SHA: base, FAIL_ON_STALE: 'true' });

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'equivalent-pr-open', equivalent_pr: '42' });
  });

  test('token step: main moved after the build step fails closed', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    expect(revalidate({ PR_LOOKUP: 'false' }).status).toBe(0);
    const tree = outputs().candidate_tree ?? '';
    expect(tree).toMatch(/^[0-9a-f]{40}$/);
    advanceMain('fix: landed after prepare', { 'src.txt': 'late\n' });

    const result = revalidate({ CANDIDATE_TREE: tree, EXPECTED_BASE_SHA: base, FAIL_ON_STALE: 'true' });

    expect(result.status).toBe(1);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'stale-base', benign_noop: 'false' });
    expect(ghLog()).toBe('');
  });

  test('first run reports ready with the validated base', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();

    const result = revalidate();

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'true', reason: 'ready', base_sha: base, main_sha: base, benign_noop: 'false' });
    expect(ghLog()).toContain('--base main');
  });

  test('stale main: reports stale-base, which is not a benign no-op', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    const moved = advanceMain('fix: another change', { 'src.txt': 'two\n' });

    const result = revalidate();

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'stale-base', main_sha: moved, benign_noop: 'false' });
    expect(outputs().detail).toContain(base);
    expect(ghLog()).toBe('');
  });

  test('#1226 sequence: a release merging during generation is a moved main first', () => {
    generateBump();
    advanceMain(`chore(release): version ${NEXT} (#1224)`, { VERSION: `${NEXT}\n` });

    const result = revalidate();

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'stale-base', benign_noop: 'false' });
  });

  test('moved main is reported before an existing tag', () => {
    generateBump();
    advanceMain(`chore(release): version ${NEXT}`, { VERSION: `${NEXT}\n` }, `v${NEXT}`);
    advanceMain('fix: change B', { 'src.txt': 'B\n' });

    expect(revalidate().status).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'stale-base', benign_noop: 'false' });
  });

  test('VERSION on main already at the version, main unchanged: already-released', () => {
    git(other, 'pull', '--quiet', '--ff-only', 'origin', 'main');
    advanceMain('chore: set VERSION', { VERSION: `${NEXT}\n` });
    git(runner, 'pull', '--quiet', '--ff-only', 'origin', 'main');
    generateBump();

    expect(revalidate().status).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'already-released', benign_noop: 'true' });
  });

  test('tag already exists: benign no-op, no local tag created', () => {
    generateBump();
    git(other, 'tag', `v${NEXT}`);
    git(other, 'push', '--quiet', 'origin', `refs/tags/v${NEXT}`);

    const result = revalidate();

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'already-tagged', benign_noop: 'true' });
    expect(git(runner, 'tag', '--list', `v${NEXT}`)).toBe('');
  });

  test('equivalent version PR already open: no-op that outputs its number', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    publish(base, { number: 42 });

    const result = revalidate();

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'equivalent-pr-open', existing_pr: '42', equivalent_pr: '42' });
  });

  test('a PR from the release branch into another base does not count', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    publish(base, { number: 42, baseRefName: 'develop' });

    const result = revalidate();

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'true', reason: 'ready' });
    expect(outputs().equivalent_pr).toBeUndefined();
  });

  test('a cross-repository PR with the same branch name does not count', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    publish(base, { number: 42, isCrossRepository: true });

    expect(revalidate().status).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'true', reason: 'ready' });
  });

  test('more than one matching open PR fails closed', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    const head = publish(base);
    setPrs([
      { number: 7, headRefOid: head },
      { number: 8, headRefOid: head },
    ]);

    const result = revalidate();

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('expected at most one');
    expect(outputs().publish).toBeUndefined();
  });

  test('open PR for the version on an older base is updated, not duplicated', () => {
    const oldBase = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    publish(oldBase, { number: 42 });
    advanceMain('fix: later change', { 'src.txt': 'three\n' });
    git(runner, 'checkout', '--quiet', '--', '.');
    git(runner, 'clean', '--quiet', '-fd');
    git(runner, 'pull', '--quiet', '--ff-only', 'origin', 'main');
    generateBump();

    const result = revalidate();

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'true', reason: 'update-existing-pr', existing_pr: '42' });
  });

  test('open PR on the same base with different content is updated', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    publish(base, { number: 42 });
    write(runner, 'artifact.js', `export const version = '${NEXT}'; // rebuilt\n`);

    const result = revalidate();

    expect(result.status).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'true', reason: 'update-existing-pr' });
  });

  test('concurrent retry: refuses a branch replayed onto a moved main, not benign', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    const moved = advanceMain('fix: raced change', { 'src.txt': 'four\n' });
    git(runner, 'fetch', '--quiet', 'origin', 'main');
    git(runner, 'add', '-A');
    git(runner, 'stash', 'push', '--quiet', '-m', 'bump');
    git(runner, 'checkout', '--quiet', '-b', BRANCH, moved);
    git(runner, 'stash', 'apply', '--quiet');
    git(runner, 'commit', '--quiet', '-am', `chore(release): version ${NEXT}`);

    const result = revalidate({ EXPECTED_BASE_SHA: base, CANDIDATE_REF: `refs/heads/${BRANCH}` });

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'stale-base', benign_noop: 'false' });
  });

  test('concurrent retry: a branch on the validated base is retried once, then no-ops', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    git(runner, 'checkout', '--quiet', '-b', BRANCH);
    git(runner, 'add', '-A');
    git(runner, 'commit', '--quiet', '-m', `chore(release): version ${NEXT}`);
    const candidate = { EXPECTED_BASE_SHA: base, CANDIDATE_REF: `refs/heads/${BRANCH}` };

    expect(revalidate(candidate).status).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'true', reason: 'ready' });

    git(runner, 'push', '--quiet', 'origin', `${BRANCH}:${BRANCH}`);
    setPrs([{ number: 9, headRefOid: git(runner, 'rev-parse', BRANCH) }]);

    expect(revalidate(candidate).status).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'equivalent-pr-open', equivalent_pr: '9', benign_noop: 'true' });
  });

  test('retry refuses a candidate whose parent is not the validated base', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    git(runner, 'checkout', '--quiet', '-b', BRANCH);
    git(runner, 'add', '-A');
    git(runner, 'commit', '--quiet', '-m', 'unrelated');
    git(runner, 'commit', '--quiet', '--allow-empty', '-m', `chore(release): version ${NEXT}`);

    const result = revalidate({ EXPECTED_BASE_SHA: base, CANDIDATE_REF: `refs/heads/${BRANCH}` });

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'stale-candidate', benign_noop: 'false' });
  });

  test('fails closed, with no benign_noop, when the open-PR lookup fails', () => {
    generateBump();

    const result = revalidate({ GH_FAIL: '1' });

    expect(result.status).not.toBe(0);
    expect(outputs().publish).toBeUndefined();
    expect(outputs().benign_noop).toBeUndefined();
  });

  test('fails closed when the remote cannot be read', () => {
    generateBump();
    git(runner, 'remote', 'set-url', 'origin', join(sandbox, 'missing.git'));

    const result = revalidate();

    expect(result.status).not.toBe(0);
    expect(outputs().publish).toBeUndefined();
  });

  test.each([
    ['missing', null, 'has no VERSION file'],
    ['empty', '\n', 'empty or malformed'],
    ['malformed', 'one.two\n', 'empty or malformed'],
  ])('fails closed when VERSION on main is %s', (_label, content, message) => {
    git(other, 'pull', '--quiet', '--ff-only', 'origin', 'main');
    if (content === null) {
      git(other, 'rm', '--quiet', 'VERSION');
    } else {
      write(other, 'VERSION', content);
      git(other, 'add', 'VERSION');
    }
    git(other, 'commit', '--quiet', '-m', 'chore: break VERSION');
    git(other, 'push', '--quiet', 'origin', 'HEAD:main');
    // Computed on that same main, so the VERSION check is what decides.
    git(runner, 'pull', '--quiet', '--ff-only', 'origin', 'main');
    generateBump();

    const result = revalidate();

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(message);
    expect(outputs().publish).toBeUndefined();
  });

  test('rejects a malformed next version and a mismatched release branch', () => {
    expect(revalidate({ NEXT_VERSION: '1.2', RELEASE_BRANCH: 'release/version-1.2' }).stderr).toContain(
      'not a valid X.Y.Z version',
    );
    const result = revalidate({ RELEASE_BRANCH: 'release/version-9.9.9' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('does not match');
  });
});
