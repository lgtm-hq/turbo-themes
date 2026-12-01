import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { copyTrackedFiles } from './helpers/tracked-copy';
import { scrubbedEnv } from './helpers/scrubbed-env';

// Issue #1526, review round 1: the hook test copied the working tree with
// `--others` and failed in CI on lgtm-ci's untracked `.lgtm-ci-tooling/`
// checkout (EISDIR). The copy must follow the index only.

let root: string;
let source: string;
let target: string;

function git(args: string[], cwd = source): void {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd,
    env: { ...scrubbedEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tracked-copy-'));
  source = join(root, 'source');
  target = join(root, 'target');
  mkdirSync(join(source, 'lib'), { recursive: true });
  writeFileSync(join(source, 'lib', 'a.txt'), 'tracked\n');
  writeFileSync(join(source, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(source, 'ignored-but-tracked.lock'), 'lock\n');
  writeFileSync(join(source, 'gone.txt'), 'deleted later\n');
  writeFileSync(join(source, '.gitignore'), '*.lock\n');
  symlinkSync('lib/a.txt', join(source, 'link'));
  symlinkSync('missing-target', join(source, 'dangling'));
  git(['init', '-q']);
  git(['add', '-A']);
  git(['add', '-f', 'ignored-but-tracked.lock']);
  git(['commit', '-q', '--no-verify', '-m', 'base']);
  // Untracked: a nested checkout like CI's tooling, a plain directory and a file.
  mkdirSync(join(source, '.lgtm-ci-tooling', 'scripts'), { recursive: true });
  writeFileSync(join(source, '.lgtm-ci-tooling', 'scripts', 'x.sh'), 'x\n');
  git(['init', '-q'], join(source, '.lgtm-ci-tooling'));
  mkdirSync(join(source, 'build-output'));
  writeFileSync(join(source, 'build-output', 'out.js'), 'out\n');
  writeFileSync(join(source, 'notes.txt'), 'untracked\n');
  unlinkSync(join(source, 'gone.txt'));
  writeFileSync(join(source, 'lib', 'a.txt'), 'edited in the working tree\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('copyTrackedFiles', () => {
  test('copies tracked files, including ones .gitignore matches, from the working tree', () => {
    const copied = copyTrackedFiles(source, target);
    expect(copied.sort()).toEqual(['.gitignore', 'dangling', 'ignored-but-tracked.lock', 'lib/a.txt', 'link', 'run.sh']);
    expect(readFileSync(join(target, 'lib', 'a.txt'), 'utf8')).toBe('edited in the working tree\n');
    expect(readFileSync(join(target, 'ignored-but-tracked.lock'), 'utf8')).toBe('lock\n');
  });

  test('leaves untracked directories and files behind, a nested checkout included', () => {
    expect(existsSync(join(source, '.lgtm-ci-tooling', '.git'))).toBe(true);
    copyTrackedFiles(source, target);
    for (const path of ['.lgtm-ci-tooling', 'build-output', 'notes.txt', 'gone.txt']) {
      expect(existsSync(join(target, path)), path).toBe(false);
    }
  });

  test('keeps symlinks as links, dangling ones included, and the executable bit', () => {
    copyTrackedFiles(source, target);
    expect(readlinkSync(join(target, 'dangling'))).toBe('missing-target');
    expect(lstatSync(join(target, 'link')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(target, 'link'))).toBe('lib/a.txt');
    expect(statSync(join(target, 'run.sh')).mode & 0o111).not.toBe(0);
  });
});
