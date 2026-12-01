import { spawnSync, execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { hookAllowedPaths, loadVersionPrCaller, ROOT } from './helpers/release-version-pr-caller';
import { scrubbedEnv } from './helpers/scrubbed-env';

// Issue #1526: the version-update hook, run as lgtm-ci runs it: from the root
// of a checkout of the default branch, with NEXT_VERSION and
// RELEASE_METADATA_PATH, no token and no CI variables. The repository is a
// copy of this working tree (tracked files, including tracked files that
// .gitignore matches, plus new unignored ones), so the real install and
// build run. It needs Bun's package cache or the npm registry.

const HOOK = String(loadVersionPrCaller().jobs[0].with['version-update-script']);
const FEATURE = 'feat: add a theme for the hook test';

// A clean runner: no user or system git config (signing, hooks, aliases).
function gitEnv(): NodeJS.ProcessEnv {
  return { ...scrubbedEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
}

function git(cwd: string, args: string[]): string {
  const identity = ['-c', 'user.name=hook-test', '-c', 'user.email=hook-test@example.invalid'];
  return execFileSync('git', [...identity, ...args], { cwd, env: gitEnv(), encoding: 'utf8' });
}

function repositoryFiles(): string[] {
  return execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
    .split('\0')
    .filter((file) => file !== '' && existsSync(join(ROOT, file)));
}

/** A repository at the current VERSION, tagged, with one feature on top. */
function makeRepository(): { dir: string; current: string; next: string } {
  const dir = join(mkdtempSync(join(tmpdir(), 'release-hook-')), 'repo');
  const files = repositoryFiles();
  for (const file of files) {
    const source = join(ROOT, file);
    const target = join(dir, file);
    const stat = lstatSync(source);
    mkdirSync(dirname(target), { recursive: true });
    if (stat.isSymbolicLink()) {
      symlinkSync(readlinkSync(source), target);
    } else {
      copyFileSync(source, target);
      chmodSync(target, stat.mode);
    }
  }
  const current = readFileSync(join(dir, 'VERSION'), 'utf8').trim();
  const [major, minor] = current.split('.').map(Number);
  const listFile = join(dirname(dir), 'files');
  writeFileSync(listFile, files.join('\0'));
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['add', '-f', `--pathspec-from-file=${listFile}`, '--pathspec-file-nul']);
  git(dir, ['commit', '-q', '--no-verify', '-m', `chore(release): version ${current}`]);
  git(dir, ['tag', `v${current}`]);
  git(dir, ['commit', '-q', '--no-verify', '--allow-empty', '-m', FEATURE]);
  return { dir, current, next: `${major}.${minor + 1}.0` };
}

function runHook(dir: string, env: NodeJS.ProcessEnv) {
  const metadata = join(dirname(dir), 'release-metadata.json');
  writeFileSync(metadata, '{"schema":1}\n');
  return spawnSync(join(dir, HOOK), [], {
    cwd: dir,
    env: { ...gitEnv(), RELEASE_METADATA_PATH: metadata, ...env },
    encoding: 'utf8',
  });
}

/** Paths that differ from HEAD, new files included. */
function changedPaths(dir: string): string[] {
  return git(dir, ['status', '--porcelain', '--untracked-files=all', '--no-renames'])
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(3))
    .sort();
}

describe('release-version-update-hook.sh (issue #1526)', () => {
  let repo: ReturnType<typeof makeRepository>;

  beforeAll(() => {
    repo = makeRepository();
  }, 60_000);

  afterAll(() => {
    rmSync(dirname(repo.dir), { recursive: true, force: true });
  });

  test.each(['GH_TOKEN', 'GITHUB_TOKEN'])('refuses to run with %s set and changes nothing', (variable) => {
    const result = runHook(repo.dir, { NEXT_VERSION: repo.next, [variable]: 'planted-token' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${variable} is set`);
    expect(changedPaths(repo.dir)).toEqual([]);
  });

  test('refuses to run without NEXT_VERSION', () => {
    const result = runHook(repo.dir, {});
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('NEXT_VERSION');
    expect(changedPaths(repo.dir)).toEqual([]);
  });

  describe('with the version the reusable computed', () => {
    let result: ReturnType<typeof runHook>;

    beforeAll(() => {
      result = runHook(repo.dir, { NEXT_VERSION: repo.next });
    }, 300_000);

    test('succeeds', () => {
      expect(result.stderr + result.stdout).not.toMatch(/::error/);
      expect(result.status).toBe(0);
    });

    test('changes exactly the files the caller allows, and nothing else', () => {
      expect(changedPaths(repo.dir)).toEqual(hookAllowedPaths());
    });

    test('writes the given version into every file it changes', () => {
      for (const file of changedPaths(repo.dir)) {
        const added = git(repo.dir, ['diff', '-U0', '--', file])
          .split('\n')
          .filter((line) => line.startsWith('+') && !line.startsWith('+++'));
        expect(added.some((line) => line.includes(repo.next)), file).toBe(true);
      }
    });

    test('leaves no trace of the old version in VERSION and package.json', () => {
      expect(readFileSync(join(repo.dir, 'VERSION'), 'utf8')).toBe(`${repo.next}\n`);
      const manifest = JSON.parse(readFileSync(join(repo.dir, 'package.json'), 'utf8')) as { version: string };
      expect(manifest.version).toBe(repo.next);
      expect(repo.next).not.toBe(repo.current);
    });

    test('adds a changelog section for the commits since the last tag', () => {
      const changelog = readFileSync(join(repo.dir, 'CHANGELOG.md'), 'utf8');
      const section = changelog.slice(changelog.indexOf(`## [${repo.next}] - `));
      expect(section.split(`## [${repo.current}]`)[0]).toContain('- Add a theme for the hook test');
    });
  });
});
