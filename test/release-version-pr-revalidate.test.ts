import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

// Issue #1227: the version-PR workflow must not publish a bump computed
// against a main that has since moved, a version that already shipped, or a
// bump an open PR already carries. These tests drive the revalidation scripts
// against throwaway Git repositories: a bare "remote", a "runner" clone that
// generates the bump, and an "other" clone that advances main concurrently.
// `gh` is a stub, so nothing touches the network or the real repository.
const ROOT = join(__dirname, '..');
const CI_DIR = join(ROOT, 'scripts/ci');
const REVALIDATE = join(CI_DIR, 'revalidate-version-pr.sh');
const VERIFY_PUBLISHED = join(CI_DIR, 'verify-published-version-pr.sh');
const SUMMARY = join(CI_DIR, 'generate-version-pr-summary.sh');
const WORKFLOW = join(ROOT, '.github/workflows/release-version-pr.yml');

const CURRENT = '1.2.3';
const NEXT = '1.2.4';
const BRANCH = `release/version-${NEXT}`;
const SCRIPT_TIMEOUT_MS = 30_000;
// Each case builds and drives several real repositories; allow for a busy
// machine running the whole suite in parallel.
const SUITE = { timeout: 60_000 };

let sandbox: string;
let remote: string;
let runner: string;
let other: string;

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

/**
 * process.env without any GIT_* variable. Git exports GIT_DIR, GIT_INDEX_FILE
 * and friends to hooks, and the pre-commit hook runs this suite: inherited,
 * they would point every git call below at the real repository.
 */
function envWithoutGit(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
}

/** Environment that isolates git and gh from the developer's machine. */
function baseEnv(): NodeJS.ProcessEnv {
  return {
    ...envWithoutGit(),
    PATH: `${join(sandbox, 'bin')}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: join(sandbox, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GH_TOKEN: '',
    GITHUB_TOKEN: '',
    GITHUB_REPOSITORY: 'example/repo',
    GITHUB_OUTPUT: join(sandbox, 'github_output'),
    GITHUB_STEP_SUMMARY: join(sandbox, 'step_summary'),
    GH_LOG: join(sandbox, 'gh.log'),
    OPEN_PR_FILE: join(sandbox, 'open-pr.txt'),
  };
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: baseEnv() });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function write(dir: string, name: string, content: string): void {
  writeFileSync(join(dir, name), content);
}

function readSandbox(name: string): string {
  try {
    return readFileSync(join(sandbox, name), 'utf8');
  } catch {
    return '';
  }
}

/** Parse $GITHUB_OUTPUT into a map (last write wins). */
function outputs(): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of readSandbox('github_output').split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) map[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return map;
}

function runScript(script: string, cwd: string, env: Record<string, string> = {}): RunResult {
  writeFileSync(join(sandbox, 'github_output'), '');
  const result = spawnSync('bash', [script], {
    cwd,
    encoding: 'utf8',
    timeout: SCRIPT_TIMEOUT_MS,
    env: { ...baseEnv(), ...env },
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function revalidate(env: Record<string, string> = {}): RunResult {
  return runScript(REVALIDATE, runner, { NEXT_VERSION: NEXT, RELEASE_BRANCH: BRANCH, ...env });
}

/**
 * Stub gh: `pr list` prints the open release PR recorded in $OPEN_PR_FILE as
 * "<number> <headRefOid>" (or nothing); `pr close` is logged. Anything else
 * fails so an unexpected API call cannot pass silently.
 */
function writeGhStub(): void {
  const path = join(sandbox, 'bin', 'gh');
  writeFileSync(
    path,
    [
      '#!/usr/bin/env bash',
      'echo "gh $*" >>"${GH_LOG}"',
      'if [[ "$1 $2" == "pr list" ]]; then',
      '  [[ -n "${GH_FAIL:-}" ]] && { echo "HTTP 502" >&2; exit 1; }',
      '  [[ -s "${OPEN_PR_FILE}" ]] && cat "${OPEN_PR_FILE}"',
      '  exit 0',
      'fi',
      'if [[ "$1 $2" == "pr close" ]]; then exit 0; fi',
      'echo "unexpected gh invocation: gh $*" >&2',
      'exit 64',
    ].join('\n'),
  );
  chmodSync(path, 0o755);
}

/** Commit a change on main from the "other" clone and push it to the remote. */
function advanceMain(message: string, files: Record<string, string>, tag?: string): string {
  git(other, 'pull', '--quiet', '--ff-only', 'origin', 'main');
  for (const [name, content] of Object.entries(files)) write(other, name, content);
  git(other, 'add', '-A');
  git(other, 'commit', '--quiet', '-m', message);
  git(other, 'push', '--quiet', 'origin', 'HEAD:main');
  if (tag) {
    git(other, 'tag', tag);
    git(other, 'push', '--quiet', 'origin', `refs/tags/${tag}`);
  }
  return git(other, 'rev-parse', 'HEAD');
}

/** What compute-next-version.mjs and the artifact rebuild leave in the runner. */
function generateBump(): void {
  write(runner, 'VERSION', `${NEXT}\n`);
  write(runner, 'CHANGELOG.md', `# Changelog\n\n## [${NEXT}]\n\n- fix: thing\n`);
  write(runner, 'artifact.js', `export const version = '${NEXT}';\n`);
}

/**
 * Stand in for create-pull-request: commit the runner's working tree on
 * `parent`, push it as the release branch and record the open PR.
 */
function publish(parent: string, prNumber = 7): string {
  const index = join(sandbox, 'publish-index');
  rmSync(index, { force: true });
  git(runner, 'fetch', '--quiet', 'origin', 'main');
  const env = { ...baseEnv(), GIT_INDEX_FILE: index };
  const run = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: runner, encoding: 'utf8', env });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  run('read-tree', parent);
  run('add', '-A');
  const tree = run('write-tree');
  const commit = run('commit-tree', tree, '-p', parent, '-m', `chore(release): version ${NEXT}`);
  git(runner, 'push', '--quiet', '--force', 'origin', `${commit}:refs/heads/${BRANCH}`);
  write(sandbox, 'open-pr.txt', `${prNumber} ${commit}\n`);
  return commit;
}

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'version-pr-revalidate-')));
  mkdirSync(join(sandbox, 'bin'));
  write(sandbox, 'gitconfig', '[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n');
  write(sandbox, 'step_summary', '');
  writeGhStub();

  remote = join(sandbox, 'remote.git');
  runner = join(sandbox, 'runner');
  other = join(sandbox, 'other');
  git(sandbox, 'init', '--quiet', '--bare', remote);
  git(sandbox, 'clone', '--quiet', remote, other);
  // Fail fast, before any commit, if git would act on a repository outside
  // the sandbox.
  expect(git(other, 'rev-parse', '--absolute-git-dir')).toBe(join(other, '.git'));
  write(other, 'VERSION', `${CURRENT}\n`);
  write(other, 'CHANGELOG.md', '# Changelog\n');
  write(other, 'artifact.js', `export const version = '${CURRENT}';\n`);
  git(other, 'add', '-A');
  git(other, 'commit', '--quiet', '-m', `chore(release): version ${CURRENT}`);
  git(other, 'tag', `v${CURRENT}`);
  git(other, 'push', '--quiet', 'origin', 'HEAD:main', `refs/tags/v${CURRENT}`);
  advanceMain('fix: a source change', { 'src.txt': 'one\n' });

  git(sandbox, 'clone', '--quiet', remote, runner);
  expect(git(runner, 'rev-parse', '--absolute-git-dir')).toBe(join(runner, '.git'));
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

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
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'equivalent-pr-open', existing_pr: '7' });
    expect(readSandbox('gh.log')).not.toContain('pr close');
  });

  test('first run reports ready with the validated base', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();

    const result = revalidate();

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'true', reason: 'ready', base_sha: base, main_sha: base });
  });

  test('stale main: an ordinary change landing during generation stops publication', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    const moved = advanceMain('fix: another change', { 'src.txt': 'two\n' });

    const result = revalidate();

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'stale-base', main_sha: moved });
    expect(outputs().detail).toContain(base);
    expect(outputs().detail).toContain(moved);
    // Stopped before asking GitHub about PRs: nothing to publish either way.
    expect(readSandbox('gh.log')).toBe('');
  });

  test('#1226 sequence: the same version merges during generation, tag not yet out', () => {
    generateBump();
    advanceMain(`chore(release): version ${NEXT} (#1224)`, { 'VERSION': `${NEXT}\n` });

    const result = revalidate();

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'already-released' });
    expect(result.stdout).toContain('::notice title=Version PR not published (already-released)::');
  });

  test('tag already exists: no-op with a clear reason', () => {
    generateBump();
    git(other, 'tag', `v${NEXT}`);
    git(other, 'push', '--quiet', 'origin', `refs/tags/v${NEXT}`);

    const result = revalidate();

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'already-tagged' });
    expect(outputs().detail).toContain(`v${NEXT} is already tagged`);
    // The check reads the remote; it never creates or rewrites local tags.
    expect(git(runner, 'tag', '--list', `v${NEXT}`)).toBe('');
  });

  test('equivalent version PR already open: no-op', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    publish(base, 42);

    const result = revalidate();

    expect(result.status, result.stderr).toBe(0);
    expect(outputs(), result.stdout + result.stderr).toMatchObject({ publish: "false", reason: "equivalent-pr-open", existing_pr: "42" });
  });

  test('open PR for the version on an older base is updated, not duplicated', () => {
    const oldBase = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    publish(oldBase, 42);

    // A later change lands; the run for it starts from the new main.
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
    publish(base, 42);
    write(runner, 'artifact.js', `export const version = '${NEXT}'; // rebuilt\n`);

    const result = revalidate();

    expect(outputs()).toMatchObject({ publish: 'true', reason: 'update-existing-pr' });
    expect(result.status).toBe(0);
  });

  test('concurrent retry: the retry path refuses a branch rebuilt onto a moved main', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    expect(revalidate().status).toBe(0);
    expect(outputs().publish).toBe('true');

    // create-pull-request re-fetched main after another change landed and
    // replayed the bump on top of it, then its push failed.
    const moved = advanceMain('fix: raced change', { 'src.txt': 'four\n' });
    git(runner, 'fetch', '--quiet', 'origin', 'main');
    git(runner, 'add', '-A');
    git(runner, 'stash', 'push', '--quiet', '-m', 'bump');
    git(runner, 'checkout', '--quiet', '-b', BRANCH, moved);
    git(runner, 'stash', 'apply', '--quiet');
    git(runner, 'commit', '--quiet', '-am', `chore(release): version ${NEXT}`);

    const result = revalidate({ EXPECTED_BASE_SHA: base, CANDIDATE_REF: `refs/heads/${BRANCH}` });

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'stale-base' });
  });

  test('concurrent retry: a branch built on the validated base may be retried once', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    git(runner, 'checkout', '--quiet', '-b', BRANCH);
    git(runner, 'add', '-A');
    git(runner, 'commit', '--quiet', '-m', `chore(release): version ${NEXT}`);
    const candidate = { EXPECTED_BASE_SHA: base, CANDIDATE_REF: `refs/heads/${BRANCH}` };

    expect(revalidate(candidate).status).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'true', reason: 'ready' });

    // The retry succeeded; a re-run of the job finds the same commit open.
    git(runner, 'push', '--quiet', 'origin', `${BRANCH}:${BRANCH}`);
    write(sandbox, 'open-pr.txt', `9 ${git(runner, 'rev-parse', BRANCH)}\n`);

    expect(revalidate(candidate).status).toBe(0);
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'equivalent-pr-open', existing_pr: '9' });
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
    expect(outputs()).toMatchObject({ publish: 'false', reason: 'stale-candidate' });
  });

  test('fails closed when the open-PR lookup fails', () => {
    generateBump();

    const result = revalidate({ GH_FAIL: '1' });

    expect(result.status).not.toBe(0);
    expect(outputs().publish).toBeUndefined();
  });

  test('fails closed when the remote cannot be read', () => {
    generateBump();
    git(runner, 'remote', 'set-url', 'origin', join(sandbox, 'missing.git'));

    const result = revalidate();

    expect(result.status).not.toBe(0);
    expect(outputs().publish).toBeUndefined();
  });

  test('rejects a release branch that does not match the version', () => {
    const result = revalidate({ RELEASE_BRANCH: 'release/version-9.9.9' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('does not match');
  });
});

describe('verify-published-version-pr.sh', SUITE, () => {
  function verify(base: string): RunResult {
    return runScript(VERIFY_PUBLISHED, runner, {
      NEXT_VERSION: NEXT,
      PR_NUMBER: '7',
      EXPECTED_BASE_SHA: base,
    });
  }

  test('accepts a PR built on the validated base', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    publish(base);

    const result = verify(base);

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ closed: 'false', stale: 'false' });
    expect(readSandbox('gh.log')).toBe('');
  });

  test('closes the PR when the version shipped while it was being published', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    const released = advanceMain(`chore(release): version ${NEXT}`, { 'VERSION': `${NEXT}\n` });
    publish(released);

    const result = verify(base);

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ closed: 'true', stale: 'false' });
    expect(readSandbox('gh.log')).toMatch(/^gh pr close 7 --repo example\/repo --comment .*#1227/m);
  });

  test('closes the PR when the tag arrived while it was being published', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    const moved = advanceMain('fix: raced', { 'src.txt': 'five\n' }, `v${NEXT}`);
    publish(moved);

    expect(verify(base).status).toBe(0);
    expect(outputs()).toMatchObject({ closed: 'true' });
    expect(outputs().detail).toContain(`tag v${NEXT} already exists`);
  });

  test('flags, but keeps, a PR replayed onto an ordinary moved main', () => {
    const base = git(runner, 'rev-parse', 'HEAD');
    generateBump();
    const moved = advanceMain('fix: raced', { 'src.txt': 'six\n' });
    publish(moved);

    const result = verify(base);

    expect(result.status, result.stderr).toBe(0);
    expect(outputs()).toMatchObject({ closed: 'false', stale: 'true' });
    expect(readSandbox('gh.log')).not.toContain('pr close');
  });

  test('fails when the release branch is missing after publication', () => {
    const base = git(runner, 'rev-parse', 'HEAD');

    expect(verify(base).status).toBe(1);
  });
});

describe('generate-version-pr-summary.sh revalidation states', SUITE, () => {
  function summary(env: Record<string, string>): string {
    write(sandbox, 'step_summary', '');
    const result = runScript(SUMMARY, sandbox, { BUMP_NEEDED: 'true', NEXT_VERSION: NEXT, ...env });
    expect(result.status, result.stderr).toBe(0);
    return readSandbox('step_summary');
  }

  test('reports a revalidation no-op with its reason and detail', () => {
    const text = summary({
      PUBLISH: 'false',
      REVALIDATE_REASON: 'stale-base',
      REVALIDATE_DETAIL: 'main moved from a to b',
      PUSH_FAILED: 'false',
    });
    expect(text).toContain('**No-op (stale-base)**');
    expect(text).toContain('main moved from a to b');
    expect(text).not.toContain('created/updated');
  });

  test('reports a closed duplicate', () => {
    const text = summary({ PUBLISH: 'true', PUBLISHED_CLOSED: 'true', PUBLISHED_DETAIL: 'closed it' });
    expect(text).toContain('**Closed duplicate**');
    expect(text).toContain('closed it');
  });

  test('reports a PR that landed on a moved main', () => {
    const text = summary({ PUBLISH: 'true', PUBLISHED_STALE: 'true', PUBLISHED_DETAIL: 'moved' });
    expect(text).toContain('moved during publication');
  });

  test('ordinary publication is unchanged', () => {
    expect(summary({ PUBLISH: 'true' })).toContain(`✅ Version PR created/updated for v${NEXT}`);
  });
});

describe('release-version-pr.yml wiring', SUITE, () => {
  type Step = { id?: string; name?: string; if?: string; run?: string; uses?: string; env?: Record<string, string> };
  const workflow = load(readFileSync(WORKFLOW, 'utf8')) as {
    concurrency: { group: string; 'cancel-in-progress': boolean };
    jobs: { 'version-pr': { steps: Step[] } };
  };
  const steps = workflow.jobs['version-pr'].steps;
  const indexOf = (id: string) => steps.findIndex((step) => step.id === id);
  const step = (id: string) => steps[indexOf(id)];

  test('revalidates after generation and gates publication on it', () => {
    const regenerate = steps.findIndex((s) => s.run === './scripts/ci/regenerate-release-artifacts.sh');
    expect(regenerate).toBeGreaterThan(-1);
    expect(indexOf('revalidate')).toBeGreaterThan(regenerate);
    expect(indexOf('create_pr')).toBe(indexOf('revalidate') + 1);
    expect(step('revalidate').run).toBe('./scripts/ci/revalidate-version-pr.sh');
    expect(step('create_pr').if).toContain("steps.revalidate.outputs.publish == 'true'");
  });

  test('revalidates the exact local branch before the push retry', () => {
    expect(indexOf('revalidate_retry')).toBeLessThan(indexOf('push_retry'));
    expect(step('revalidate_retry').env).toMatchObject({
      EXPECTED_BASE_SHA: '${{ steps.revalidate.outputs.base_sha }}',
    });
    expect(step('revalidate_retry').env?.CANDIDATE_REF).toContain('refs/heads/release/version-');
    expect(step('push_retry').if).toContain("steps.revalidate_retry.outputs.publish == 'true'");
  });

  test('checks the published PR before requesting review or enabling auto-merge', () => {
    const verifyIndex = indexOf('verify_published');
    const review = steps.findIndex((s) => s.name === 'Request CODEOWNER review');
    const autoMerge = steps.findIndex((s) => s.name === 'Enable auto-merge');
    expect(verifyIndex).toBeGreaterThan(indexOf('push_retry'));
    expect(verifyIndex).toBeLessThan(review);
    expect(steps[review].if).toContain("steps.verify_published.outputs.closed != 'true'");
    expect(steps[autoMerge].if).toContain("steps.verify_published.outputs.closed != 'true'");
    expect(steps[autoMerge].if).toContain("steps.verify_published.outputs.stale != 'true'");
  });

  test('keeps runs serialised without relying on cancellation', () => {
    expect(workflow.concurrency).toEqual({ group: 'release-version-pr', 'cancel-in-progress': false });
  });
});
