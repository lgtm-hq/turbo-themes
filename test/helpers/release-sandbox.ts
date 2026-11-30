import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect } from 'vitest';
import { writeGhStub, writePrepareStubs } from './release-stubs';

// Sandbox for the version-PR script tests (#1227). The scripts run against
// throwaway Git repositories: a bare "remote", a "runner" clone that
// generates the bump, and an "other" clone that advances main concurrently.
// `gh` is a stub backed by JSON files, so nothing touches the network or the
// real repository.

const ROOT = join(__dirname, '..', '..');
const CI_DIR = join(ROOT, 'scripts/ci');
export const PREPARE = join(CI_DIR, 'prepare-version-pr.sh');
export const REVALIDATE = join(CI_DIR, 'revalidate-version-pr.sh');
export const VERIFY_PUBLISHED = join(CI_DIR, 'verify-published-version-pr.sh');
export const SUMMARY = join(CI_DIR, 'generate-version-pr-summary.sh');
export const WORKFLOW = join(ROOT, '.github/workflows/release-version-pr.yml');

export const CURRENT = '1.2.3';
export const NEXT = '1.2.4';
export const BRANCH = `release/version-${NEXT}`;
const BOT = 'app/lgtm-release-bot';
const SCRIPT_TIMEOUT_MS = 30_000;
// Each case builds and drives several real repositories; allow for a busy
// machine running the whole suite in parallel.
export const SUITE = { timeout: 60_000 };

// Live bindings: set by the beforeEach that useReleaseSandbox() registers.
export let sandbox: string;
export let remote: string;
export let runner: string;
export let other: string;

export interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface PrState {
  number: number;
  headRefOid: string;
  headRefName?: string;
  baseRefName?: string;
  isCrossRepository?: boolean;
  author?: string;
  autoMerge?: boolean;
}

/**
 * Only these variables are inherited. Everything else is dropped: git
 * exports GIT_DIR, GIT_INDEX_FILE and friends to hooks (the pre-commit hook
 * runs this suite), and the scripts read RELEASE_REMOTE, GH_TOKEN, BASH_ENV
 * and more. Inherited, any of them could point a test at a real repository.
 */
const INHERITED = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'];

function isolatedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of INHERITED) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

/** Environment that isolates git and gh from the developer's machine. */
function baseEnv(): NodeJS.ProcessEnv {
  return {
    ...isolatedEnv(),
    PATH: `${join(sandbox, 'bin')}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: join(sandbox, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GITHUB_REPOSITORY: 'example/repo',
    GITHUB_OUTPUT: join(sandbox, 'github_output'),
    GITHUB_STEP_SUMMARY: join(sandbox, 'step_summary'),
    GH_STATE: join(sandbox, 'gh'),
    OTHER: other,
    LOGS: join(sandbox, 'logs'),
  };
}

export function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: baseEnv() });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

export function write(dir: string, name: string, content: string): void {
  writeFileSync(join(dir, name), content);
}

export function readSandbox(name: string): string {
  try {
    return readFileSync(join(sandbox, name), 'utf8');
  } catch {
    return '';
  }
}

export function ghLog(): string {
  return readSandbox('logs/gh.log');
}

/** Parse $GITHUB_OUTPUT into a map (last write wins). */
export function outputs(): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of readSandbox('github_output').split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) map[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return map;
}

export function runScript(script: string, cwd: string, env: Record<string, string> = {}): RunResult {
  writeFileSync(join(sandbox, 'github_output'), '');
  const result = spawnSync('bash', [script], {
    cwd,
    encoding: 'utf8',
    timeout: SCRIPT_TIMEOUT_MS,
    env: { ...baseEnv(), ...env },
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export function revalidate(env: Record<string, string> = {}): RunResult {
  return runScript(REVALIDATE, runner, { NEXT_VERSION: NEXT, RELEASE_BRANCH: BRANCH, ...env });
}

export function prepare(env: Record<string, string> = {}): RunResult {
  return runScript(PREPARE, runner, {
    COMPUTE_CMD: 'stub-compute',
    REGENERATE_CMD: 'stub-regenerate',
    INSTALL_CMD: 'stub-install',
    ...env,
  });
}

/** Commit a change on main from the "other" clone and push it to the remote. */
export function advanceMain(message: string, files: Record<string, string>, tag?: string): string {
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
export function generateBump(): void {
  write(runner, 'VERSION', `${NEXT}\n`);
  write(runner, 'CHANGELOG.md', `# Changelog\n\n## [${NEXT}]\n\n- fix: thing\n`);
  write(runner, 'artifact.js', `export const version = '${NEXT}';\n`);
}

/** Record open PRs for `gh pr list` and `gh pr view`. */
export function setPrs(prs: PrState[]): void {
  mkdirSync(join(sandbox, 'gh'), { recursive: true });
  const full = prs.map((pr) => ({
    number: pr.number,
    headRefOid: pr.headRefOid,
    headRefName: pr.headRefName ?? BRANCH,
    baseRefName: pr.baseRefName ?? 'main',
    isCrossRepository: pr.isCrossRepository ?? false,
  }));
  write(join(sandbox, 'gh'), 'prs.json', JSON.stringify(full));
  for (const pr of prs) {
    write(
      join(sandbox, 'gh'),
      `pr-${pr.number}.json`,
      JSON.stringify({
        number: pr.number,
        state: 'OPEN',
        author: { login: pr.author ?? BOT, is_bot: true },
        headRefName: pr.headRefName ?? BRANCH,
        baseRefName: pr.baseRefName ?? 'main',
        isCrossRepository: pr.isCrossRepository ?? false,
        autoMergeRequest: pr.autoMerge ? { mergeMethod: 'SQUASH' } : null,
      }),
    );
  }
}

/**
 * Stand in for create-pull-request: commit the runner's working tree on
 * `parent`, push it as the release branch and record the open PR.
 */
export function publish(parent: string, pr: Partial<PrState> = {}): string {
  const index = join(sandbox, 'publish-index');
  rmSync(index, { force: true });
  git(runner, 'fetch', '--quiet', 'origin', 'main');
  const env = { ...baseEnv(), GIT_INDEX_FILE: index };
  const run = (...args: string[]): string => {
    const result = spawnSync('git', args, { cwd: runner, encoding: 'utf8', env });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  run('read-tree', parent);
  run('add', '-A');
  const tree = run('write-tree');
  const commit = run('commit-tree', tree, '-p', parent, '-m', `chore(release): version ${NEXT}`);
  git(runner, 'push', '--quiet', '--force', 'origin', `${commit}:refs/heads/${BRANCH}`);
  setPrs([{ number: 7, headRefOid: commit, ...pr }]);
  return commit;
}

/** Registers the per-test sandbox: fresh repositories, stubs and logs. */
export function useReleaseSandbox(): void {
  beforeEach(() => {
    sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'version-pr-revalidate-')));
    mkdirSync(join(sandbox, 'bin'));
    mkdirSync(join(sandbox, 'logs'));
    write(sandbox, 'gitconfig', '[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n');
    write(sandbox, 'step_summary', '');
    remote = join(sandbox, 'remote.git');
    runner = join(sandbox, 'runner');
    other = join(sandbox, 'other');
    writeGhStub(join(sandbox, 'bin'));
    writePrepareStubs(join(sandbox, 'bin'));

    git(sandbox, 'init', '--quiet', '--bare', remote);
    git(sandbox, 'clone', '--quiet', remote, other);
    // Fail fast, before any commit, if git would act on a repository outside
    // the sandbox.
    expect(git(other, 'rev-parse', '--absolute-git-dir')).toBe(join(other, '.git'));
    write(other, 'VERSION', `${CURRENT}\n`);
    write(other, 'CHANGELOG.md', '# Changelog\n');
    write(other, 'artifact.js', `export const version = '${CURRENT}';\n`);
    write(other, 'bun.lock', 'lock\n');
    write(other, '.gitignore', 'dist/\nnode_modules/\n');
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
}
