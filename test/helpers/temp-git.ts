import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { scrubbedEnv } from './scrubbed-env';

/**
 * Git in temporary test repositories, as on a clean runner: no user or
 * system config (signing, hooks, aliases), a fixed identity, and no
 * automatic gc or maintenance, which would otherwise keep writing into
 * `.git` in the background after a commit and race the test's cleanup.
 */
export function gitEnv(): NodeJS.ProcessEnv {
  return { ...scrubbedEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
}

const CONFIG = [
  ['user.name', 'test'],
  ['user.email', 'test@example.invalid'],
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
].flatMap(([key, value]) => ['-c', `${key}=${value}`]);

/** Runs git in `cwd` with the settings above; returns its output. */
export function git(cwd: string, args: string[]): string {
  return execFileSync('git', [...CONFIG, ...args], { cwd, env: gitEnv(), encoding: 'utf8' });
}

/** Removes a temporary directory, retrying briefly as Node documents for busy trees. */
export function removeTempDir(path: string): void {
  rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
