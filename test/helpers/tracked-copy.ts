import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readlinkSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { scrubbedEnv } from './scrubbed-env';

/**
 * Copies the files git tracks in `source` (as they are in its working tree)
 * into `target`, keeping symlinks and file modes. Only the index decides
 * what is copied: untracked files and directories, such as CI's
 * `.lgtm-ci-tooling/` checkout or build output, never are, and a tracked
 * file deleted from the working tree is skipped.
 */
export function copyTrackedFiles(source: string, target: string): string[] {
  const files = execFileSync('git', ['ls-files', '-z', '--cached'], {
    cwd: source,
    encoding: 'utf8',
    env: { ...scrubbedEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    maxBuffer: 64 * 1024 * 1024,
  })
    .split('\0')
    // lstat, not exists: a dangling tracked symlink is still copied.
    .filter((file) => file !== '' && lstatSync(join(source, file), { throwIfNoEntry: false }) !== undefined);
  for (const file of files) {
    const from = join(source, file);
    const to = join(target, file);
    const stat = lstatSync(from);
    mkdirSync(dirname(to), { recursive: true });
    if (stat.isSymbolicLink()) {
      symlinkSync(readlinkSync(from), to);
    } else {
      copyFileSync(from, to);
      chmodSync(to, stat.mode);
    }
  }
  return files;
}
