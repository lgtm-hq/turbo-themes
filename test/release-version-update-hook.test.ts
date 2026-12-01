import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { hookAllowedPaths, hookScript, ROOT } from './helpers/release-version-pr-caller';
import { scrubbedEnv } from './helpers/scrubbed-env';
import { copyTrackedFiles } from './helpers/tracked-copy';

// Issue #1526: the version-update hook, run as lgtm-ci runs it: from the root
// of a checkout, with NEXT_VERSION and RELEASE_METADATA_PATH, no token and no
// CI variables. Of the files lgtm-ci's updaters write before the hook, only
// package.json is set to the next version here: it is the one the hook and
// the build read (the build stamps its version into every artifact). The
// checkout is a copy of this repository's tracked files, so the real install
// and build run. It needs Bun's package cache or the npm registry.

const HOOK = hookScript();

// A clean runner: no user or system git config (signing, hooks, aliases).
function gitEnv(): NodeJS.ProcessEnv {
  return { ...scrubbedEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
}

function git(cwd: string, args: string[]): string {
  const identity = ['-c', 'user.name=hook-test', '-c', 'user.email=hook-test@example.invalid'];
  return execFileSync('git', [...identity, ...args], { cwd, env: gitEnv(), encoding: 'utf8' });
}

function packageVersion(dir: string): string {
  return (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version: string }).version;
}

/**
 * A checkout at the next minor version, as lgtm-ci's node updater leaves
 * package.json, committed so that `git status` shows only the hook's changes
 * (the reusable diffs the hook against the same prepared state).
 */
function preparedCheckout(): { dir: string; current: string; next: string } {
  const dir = join(mkdtempSync(join(tmpdir(), 'release-hook-')), 'repo');
  copyTrackedFiles(ROOT, dir);
  const current = packageVersion(dir);
  const [major, minor] = current.split('.').map(Number);
  const next = `${major}.${minor + 1}.0`;
  const manifest = readFileSync(join(dir, 'package.json'), 'utf8');
  writeFileSync(join(dir, 'package.json'), manifest.replace(`"version": "${current}"`, `"version": "${next}"`));
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['add', '-A', '-f']);
  git(dir, ['commit', '-q', '--no-verify', '-m', `chore(release): version ${next}`]);
  return { dir, current, next };
}

// Below the 300 s budget of the real run, so a stalled install fails the test.
const HOOK_TIMEOUT_MS = 280_000;

/** Runs the hook from `cwd` (the checkout root by default), as the reusable does. */
function runHook(dir: string, env: NodeJS.ProcessEnv, cwd = dir) {
  const metadata = join(dirname(dir), 'release-metadata.json');
  writeFileSync(metadata, '{"schema":1}\n');
  return spawnSync(join(dir, HOOK), [], {
    cwd,
    env: { ...gitEnv(), RELEASE_METADATA_PATH: metadata, ...env },
    encoding: 'utf8',
    timeout: HOOK_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
}

/** Paths that differ from the prepared commit, new files included. */
function changedPaths(dir: string): string[] {
  return git(dir, ['status', '--porcelain', '--untracked-files=all', '--no-renames'])
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(3))
    .sort();
}

describe('release-version-update-hook.sh (issue #1526)', () => {
  let checkout: ReturnType<typeof preparedCheckout>;

  beforeAll(() => {
    checkout = preparedCheckout();
  }, 60_000);

  afterAll(() => {
    if (checkout) rmSync(dirname(checkout.dir), { recursive: true, force: true });
  });

  test('the prepared checkout carries the next version in package.json', () => {
    expect(packageVersion(checkout.dir)).toBe(checkout.next);
    expect(checkout.next).not.toBe(checkout.current);
  });

  test.each(['GH_TOKEN', 'GITHUB_TOKEN'])('refuses to run with %s set and changes nothing', (variable) => {
    const result = runHook(checkout.dir, { NEXT_VERSION: checkout.next, [variable]: 'planted-token' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${variable} is set`);
    expect(changedPaths(checkout.dir)).toEqual([]);
  });

  test('refuses to run without NEXT_VERSION and changes nothing', () => {
    const result = runHook(checkout.dir, { NEXT_VERSION: undefined });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('NEXT_VERSION: NEXT_VERSION is required');
    expect(changedPaths(checkout.dir)).toEqual([]);
  });

  test('refuses a checkout whose package.json does not carry NEXT_VERSION, and changes nothing', () => {
    const result = runHook(checkout.dir, { NEXT_VERSION: checkout.current });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`package.json has version ${checkout.next}, expected ${checkout.current}`);
    expect(changedPaths(checkout.dir)).toEqual([]);
  });

  test('refuses to run outside the repository root, and changes nothing', () => {
    const result = runHook(checkout.dir, { NEXT_VERSION: checkout.next }, join(checkout.dir, 'scripts'));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('run from the repository root');
    expect(changedPaths(checkout.dir)).toEqual([]);
  });

  describe('on the checkout lgtm-ci prepared', () => {
    // A checkout of its own: the build changes it, and the refusals above
    // must see a clean one whatever order the tests run in.
    let built: ReturnType<typeof preparedCheckout>;
    let result: ReturnType<typeof runHook>;

    // Separate hooks, so the hook run's own timeout falls inside its budget.
    beforeAll(() => {
      built = preparedCheckout();
    }, 60_000);

    beforeAll(() => {
      result = runHook(built.dir, { NEXT_VERSION: built.next });
    }, 300_000);

    afterAll(() => {
      if (built) rmSync(dirname(built.dir), { recursive: true, force: true });
    });

    test('succeeds', () => {
      expect(result.stderr + result.stdout).not.toMatch(/::error/);
      expect(result.status).toBe(0);
    });

    test('changes exactly the files the caller allows, and nothing else', () => {
      expect(changedPaths(built.dir)).toEqual([...hookAllowedPaths()].sort());
    });

    test('writes the given version into every file it changes', () => {
      const changed = changedPaths(built.dir);
      expect(changed.length).toBeGreaterThan(0);
      for (const file of changed) {
        const added = git(built.dir, ['diff', '-U0', '--', file])
          .split('\n')
          .filter((line) => line.startsWith('+') && !line.startsWith('+++'));
        expect(added.some((line) => line.includes(built.next)), file).toBe(true);
      }
    });
  });
});
