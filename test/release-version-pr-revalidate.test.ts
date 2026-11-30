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
// bump an open PR already carries, and must not leave a change unreleased.
// These tests drive the scripts against throwaway Git repositories: a bare
// "remote", a "runner" clone that generates the bump, and an "other" clone
// that advances main concurrently. `gh` is a stub backed by JSON files, so
// nothing touches the network or the real repository.
const ROOT = join(__dirname, '..');
const CI_DIR = join(ROOT, 'scripts/ci');
const PREPARE = join(CI_DIR, 'prepare-version-pr.sh');
const REVALIDATE = join(CI_DIR, 'revalidate-version-pr.sh');
const VERIFY_PUBLISHED = join(CI_DIR, 'verify-published-version-pr.sh');
const SUMMARY = join(CI_DIR, 'generate-version-pr-summary.sh');
const WORKFLOW = join(ROOT, '.github/workflows/release-version-pr.yml');

const CURRENT = '1.2.3';
const NEXT = '1.2.4';
const BRANCH = `release/version-${NEXT}`;
const BOT = 'app/lgtm-release-bot';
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

function ghLog(): string {
  return readSandbox('logs/gh.log');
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

function writeExecutable(name: string, lines: string[]): void {
  const path = join(sandbox, 'bin', name);
  writeFileSync(path, ['#!/usr/bin/env bash', 'set -euo pipefail', ...lines].join('\n') + '\n');
  chmodSync(path, 0o755);
}

/**
 * Stub gh backed by $GH_STATE: `pr list` prints prs.json (the script must
 * filter it), `pr view N` prints pr-N.json, `pr merge N --disable-auto`
 * clears autoMergeRequest (unless GH_DISABLE_NOOP is set), `pr close` is
 * logged. Anything else fails so an unexpected API call cannot pass silently.
 */
function writeGhStub(): void {
  writeExecutable('gh', [
    'echo "gh $*" >>"${LOGS}/gh.log"',
    'echo "token=${GH_TOKEN:-}" >>"${LOGS}/gh-token.log"',
    'case "$1 $2" in',
    '  "pr list")',
    '    [[ -n "${GH_FAIL:-}" ]] && { echo "HTTP 502" >&2; exit 1; }',
    '    if [[ -f "${GH_STATE}/prs.json" ]]; then cat "${GH_STATE}/prs.json"; else echo "[]"; fi ;;',
    '  "pr view")',
    '    cat "${GH_STATE}/pr-$3.json" ;;',
    '  "pr merge")',
    '    [[ " $* " == *" --disable-auto "* ]] || { echo "unexpected merge: $*" >&2; exit 64; }',
    '    if [[ -z "${GH_DISABLE_NOOP:-}" ]]; then',
    '      jq ".autoMergeRequest = null" "${GH_STATE}/pr-$3.json" >"${GH_STATE}/tmp.json"',
    '      mv "${GH_STATE}/tmp.json" "${GH_STATE}/pr-$3.json"',
    '    fi ;;',
    '  "pr close") ;;',
    '  *) echo "unexpected gh invocation: gh $*" >&2; exit 64 ;;',
    'esac',
  ]);
}

/**
 * Stubs for prepare-version-pr.sh. compute bumps VERSION (patch, or minor
 * with STUB_MINOR=1) and records the commit it ran on; regenerate writes the
 * artifact and, while fewer than ADVANCE_TIMES advances have happened, moves
 * main from the "other" clone (a release commit for ADVANCE_RELEASE=<ver>).
 */
function writePrepareStubs(): void {
  // Walks from its own process up to (not including) STOP_PID, the test
  // runner, reading each ancestor's original environment block: /proc on
  // Linux, `ps eww` elsewhere. Reports planted token names, never values.
  writeExecutable('ancestry-scan', [
    'log="${LOGS}/ancestry-$1.log"',
    'pid=$$',
    'while [[ -n "${pid}" && "${pid}" != 0 && "${pid}" != 1 && "${pid}" != "${STOP_PID:-0}" ]]; do',
    '  if [[ -r "/proc/${pid}/environ" ]]; then',
    '    block=$(tr "\\0" "\\n" <"/proc/${pid}/environ")',
    '  else',
    '    block=$(ps eww -o command= -p "${pid}" | tr " " "\\n")',
    '  fi',
    '  echo "scanned ${pid}" >>"${log}"',
    '  while read -r name value; do',
    '    [[ -n "${name}" ]] || continue',
    '    if grep -qE "^${name}=" <<<"${block}" || grep -qF -- "${value}" <<<"${block}"; then',
    '      echo "FOUND ${pid} ${name}" >>"${log}"',
    '    fi',
    '  done <"${PLANTED_FILE:-/dev/null}"',
    '  pid=$(ps -o ppid= -p "${pid}" | tr -d " ")',
    'done',
  ]);
  writeExecutable('stub-compute', [
    'ancestry-scan compute',
    'env >>"${LOGS}/env-compute.log"',
    'git rev-parse HEAD >>"${LOGS}/compute.log"',
    'if [[ "${STUB_NO_BUMP:-}" == 1 ]]; then echo "bump_needed=false" >>"${GITHUB_OUTPUT}"; exit 0; fi',
    'IFS=. read -r major minor patch <<<"$(tr -d "[:space:]" <VERSION)"',
    'next="${major}.${minor}.$((patch + 1))"',
    '[[ "${STUB_MINOR:-}" == 1 ]] && next="${major}.$((minor + 1)).0"',
    'echo "${next}" >VERSION',
    'printf "# Changelog\\n\\n## [%s] computed on %s\\n" "${next}" "$(git rev-parse HEAD)" >CHANGELOG.md',
    'printf "bump_needed=true\\nnext_version=%s\\npr_title=chore(release): version %s\\npr_body_file=/dev/null\\n" "${next}" "${next}" >>"${GITHUB_OUTPUT}"',
  ]);
  writeExecutable('stub-regenerate', [
    'ancestry-scan regenerate',
    'env >>"${LOGS}/env-regenerate.log"',
    // What ignored build output and installed dependencies look like here.
    'echo "$(git rev-parse HEAD) dist=[$(ls dist 2>/dev/null | tr "\\n" " ")] marker=$([[ -f node_modules/marker ]] && echo yes || echo no)" >>"${LOGS}/regenerate.log"',
    'mkdir -p dist && echo built >"dist/built-$(git rev-parse --short HEAD)"',
    'echo "export const version = \'$(tr -d "[:space:]" <VERSION)\';" >artifact.js',
    'done_count=$(grep -c . "${LOGS}/advance.log" 2>/dev/null || true)',
    'if [[ "${done_count:-0}" -lt "${ADVANCE_TIMES:-0}" ]]; then',
    '  cd "${OTHER}"',
    '  git pull --quiet --ff-only origin main',
    '  if [[ -n "${ADVANCE_RELEASE:-}" ]]; then',
    '    echo "${ADVANCE_RELEASE}" >VERSION',
    '    git commit --quiet --allow-empty -am "chore(release): version ${ADVANCE_RELEASE} (#1224)"',
    '    if [[ -n "${ADVANCE_TAG:-}" ]]; then',
    '      git tag "v${ADVANCE_RELEASE}"',
    '      git push --quiet origin "refs/tags/v${ADVANCE_RELEASE}"',
    '    fi',
    '  else',
    '    echo "change ${done_count}" >>src.txt',
    '    [[ -n "${ADVANCE_LOCK:-}" ]] && echo "lock ${done_count}" >>bun.lock',
    '    git add -A',
    '    git commit --quiet -m "fix: concurrent change ${done_count}"',
    '  fi',
    '  git push --quiet origin HEAD:main',
    '  git rev-parse HEAD >>"${LOGS}/advance.log"',
    'fi',
  ]);
  writeExecutable('stub-install', [
    'ancestry-scan install',
    'env >>"${LOGS}/env-install.log"',
    'echo installed >>"${LOGS}/install.log"',
  ]);
}

function prepare(env: Record<string, string> = {}): RunResult {
  return runScript(PREPARE, runner, {
    COMPUTE_CMD: 'stub-compute',
    REGENERATE_CMD: 'stub-regenerate',
    INSTALL_CMD: 'stub-install',
    ...env,
  });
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

interface PrState {
  number: number;
  headRefOid: string;
  headRefName?: string;
  baseRefName?: string;
  isCrossRepository?: boolean;
  author?: string;
  autoMerge?: boolean;
}

/** Record open PRs for `gh pr list` and `gh pr view`. */
function setPrs(prs: PrState[]): void {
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
function publish(parent: string, pr: Partial<PrState> = {}): string {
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
  setPrs([{ number: 7, headRefOid: commit, ...pr }]);
  return commit;
}

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'version-pr-revalidate-')));
  mkdirSync(join(sandbox, 'bin'));
  mkdirSync(join(sandbox, 'logs'));
  write(sandbox, 'gitconfig', '[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n');
  write(sandbox, 'step_summary', '');
  remote = join(sandbox, 'remote.git');
  runner = join(sandbox, 'runner');
  other = join(sandbox, 'other');
  writeGhStub();
  writePrepareStubs();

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

describe('test isolation', SUITE, () => {
  test('inherited variables the scripts read never reach a child process', () => {
    const planted: Record<string, string> = {
      RELEASE_REMOTE: 'https://github.com/lgtm-hq/turbo-themes.git',
      RELEASE_GH_TOKEN: 'planted-release-token',
      GH_TOKEN: 'planted-gh-token',
      GITHUB_TOKEN: 'planted-github-token',
      BASH_ENV: '/nonexistent/evil.sh',
      GIT_DIR: '/nonexistent/.git',
      EXPECTED_BASE_SHA: 'f'.repeat(40),
    };
    const saved: Record<string, string | undefined> = {};
    for (const key of Object.keys(planted)) saved[key] = process.env[key];
    const dump = join(sandbox, 'dump-env.sh');
    writeFileSync(dump, 'env >"${LOGS}/child-env.log"\n');
    try {
      Object.assign(process.env, planted);
      expect(runScript(dump, sandbox).status).toBe(0);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    const childEnv = readSandbox('logs/child-env.log');
    expect(childEnv).toContain('GITHUB_REPOSITORY=example/repo');
    for (const [key, value] of Object.entries(planted)) {
      expect(childEnv, key).not.toMatch(new RegExp(`^${key}=`, 'm'));
      expect(childEnv, key).not.toContain(value);
    }
    for (const key of Object.keys(planted)) expect(process.env[key], key).toBe(saved[key]);
  });
});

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

  /** The env block the workflow gives the prepare step, with planted secrets. */
  function workflowPrepareEnv(planted: Record<string, string>): Record<string, string> {
    const workflow = load(readFileSync(WORKFLOW, 'utf8')) as {
      jobs: { 'version-pr': { steps: { id?: string; env?: Record<string, string> }[] } };
    };
    const prepareStep = workflow.jobs['version-pr'].steps.find((st) => st.id === 'version');
    const resolved: Record<string, string> = {};
    for (const [key, value] of Object.entries(prepareStep?.env ?? {})) {
      resolved[key] = /steps\.app-token|secrets\.|github\.token/.test(String(value))
        ? planted.RELEASE_GH_TOKEN
        : String(value);
    }
    return resolved;
  }

  const PLANTED = {
    RELEASE_GH_TOKEN: 'planted-release-token-1227',
    GH_TOKEN: 'planted-gh-token-1227',
    GITHUB_TOKEN: 'planted-github-token-1227',
  };

  function plant(): Record<string, string> {
    write(sandbox, 'planted.txt', Object.entries(PLANTED).map(([k, v]) => `${k} ${v}`).join('\n') + '\n');
    return { PLANTED_FILE: join(sandbox, 'planted.txt'), STOP_PID: String(process.pid) };
  }

  function ancestry(name: string): { scanned: number; found: string[] } {
    const lines = readSandbox(`logs/ancestry-${name}.log`).trim().split('\n').filter(Boolean);
    return {
      scanned: lines.filter((line) => line.startsWith('scanned ')).length,
      found: lines.filter((line) => line.startsWith('FOUND ')),
    };
  }

  test('no token anywhere in the ancestry or environment of compute, regenerate or install', () => {
    const stepEnv = workflowPrepareEnv(PLANTED);

    const result = prepare({ ...stepEnv, ...plant(), ADVANCE_TIMES: '1', ADVANCE_LOCK: '1' });

    expect(result.status, result.stderr).toBe(0);
    expect(readSandbox('logs/install.log')).toBe('installed\n');
    for (const name of ['compute', 'regenerate', 'install']) {
      const scan = ancestry(name);
      // stub, bash -c, prepare-version-pr.sh: the walk really went up.
      expect(scan.scanned, name).toBeGreaterThanOrEqual(3);
      expect(scan.found, name).toEqual([]);
      const env = readSandbox(`logs/env-${name}.log`);
      for (const [key, value] of Object.entries(PLANTED)) {
        expect(env, `${name} ${key}`).not.toMatch(new RegExp(`^${key}=`, 'm'));
        expect(env, `${name} ${key}`).not.toContain(value);
      }
    }
  });

  test('the ancestry scan does find a token that an ancestor still holds', () => {
    // Positive control: an ancestor holds the token and strips it only for
    // its child. Unsetting is not enough; the scan must catch it.
    const wrapper = join(sandbox, 'leaky-step.sh');
    writeFileSync(wrapper, `env -u RELEASE_GH_TOKEN bash ${JSON.stringify(PREPARE)}\n`);

    const result = runScript(wrapper, runner, {
      COMPUTE_CMD: 'stub-compute',
      REGENERATE_CMD: 'stub-regenerate',
      INSTALL_CMD: 'stub-install',
      RELEASE_GH_TOKEN: PLANTED.RELEASE_GH_TOKEN,
      ...plant(),
    });

    expect(result.status, result.stderr).toBe(0);
    expect(ancestry('compute').found.join('\n')).toContain('RELEASE_GH_TOKEN');
  });

  test('refuses to run with a token in its environment', () => {
    for (const key of Object.keys(PLANTED)) {
      const result = prepare({ [key]: 'x' });
      expect(result.status, key).toBe(1);
      expect(result.stderr, key).toContain(`${key} is set`);
    }
    expect(readSandbox('logs/compute.log')).toBe('');
  });

  test('makes no gh call; its git reads carry no credentials', () => {
    const result = prepare({ ADVANCE_TIMES: '1' });

    expect(result.status, result.stderr).toBe(0);
    expect(ghLog()).toBe('');
    expect(outputs()).toMatchObject({ publish: 'true', reason: 'ready' });
    expect(outputs().candidate_tree).toMatch(/^[0-9a-f]{40}$/);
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
    const tree = outputs().candidate_tree;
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
    const tree = outputs().candidate_tree;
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
      REVALIDATE_REASON: 'already-tagged',
      REVALIDATE_DETAIL: 'tagged',
      REVALIDATE_BENIGN: 'true',
    });
    expect(text).toContain('**No-op (already-tagged)**');
    expect(text).toContain('tagged');
    expect(text).not.toContain('created/updated');
  });

  test('a failed push whose retry revalidation found main stale is a push failure, not a no-op', () => {
    const text = summary({
      PUSH_FAILED: 'true',
      PUBLISH: 'false',
      REVALIDATE_REASON: 'stale-base',
      REVALIDATE_DETAIL: 'main moved',
      REVALIDATE_BENIGN: 'false',
    });
    expect(text).toContain('❌ **Push failed**');
    expect(text).toContain('revalidation reported stale-base');
    expect(text).not.toContain('No-op');
  });

  test('a non-benign publish=false is reported as a failure', () => {
    const text = summary({ PUBLISH: 'false', REVALIDATE_REASON: 'release-ambiguous', REVALIDATE_BENIGN: 'false' });
    expect(text).toContain('❌ **Not published (release-ambiguous)**');
    expect(text).not.toContain('No-op');
  });

  test('a closed duplicate wins over a benign no-op', () => {
    const text = summary({
      PUBLISH: 'false',
      REVALIDATE_REASON: 'equivalent-pr-open',
      REVALIDATE_BENIGN: 'true',
      PUBLISHED_CLOSED: 'true',
      PUBLISHED_DETAIL: 'closed it',
    });
    expect(text).toContain('**Closed duplicate**');
    expect(text).not.toContain('No-op');
  });

  test('reports main-unstable as a failure, not a no-op', () => {
    const text = summary({ PUBLISH: 'false', REVALIDATE_REASON: 'main-unstable', REVALIDATE_DETAIL: 'kept moving' });
    expect(text).toContain('❌ **Not published (main-unstable)**');
    expect(text).not.toContain('No-op');
  });

  test('reports a closed duplicate, also when revalidation was a no-op', () => {
    expect(summary({ PUBLISH: 'true', PUBLISHED_CLOSED: 'true', PUBLISHED_DETAIL: 'closed it' })).toContain(
      '**Closed duplicate**',
    );
    const text = summary({
      PUBLISH: 'false',
      REVALIDATE_REASON: 'equivalent-pr-open',
      PUBLISHED_CLOSED: 'true',
      PUBLISHED_DETAIL: 'closed it',
    });
    expect(text).toContain('**Closed duplicate**');
    expect(text).toContain('closed it');
    expect(text).not.toContain('No-op');
  });

  test('reports a stale PR and a PR that is not ours', () => {
    expect(summary({ PUBLISH: 'true', PUBLISHED_STALE: 'true', PUBLISHED_DETAIL: 'moved' })).toContain(
      'Stale, auto-merge off',
    );
    expect(summary({ PUBLISH: 'true', PUBLISHED_OWN: 'false', PUBLISHED_DETAIL: 'foreign' })).toContain(
      "Not this workflow's PR",
    );
  });

  test('reports a failed check instead of a created PR', () => {
    const text = summary({ PUBLISH: 'true', CHECK_FAILED: 'true' });
    expect(text).toContain('❌ **Check failed**');
    expect(text).not.toContain('✅ Version PR created/updated');
  });

  test('a failed check does not hide a decision the check did report', () => {
    const text = summary({
      PUBLISH: 'false',
      REVALIDATE_REASON: 'stale-base',
      REVALIDATE_BENIGN: 'false',
      CHECK_FAILED: 'true',
    });
    expect(text).toContain('❌ **Not published (stale-base)**');
    expect(text).not.toContain('Check failed');
  });

  test('mentions recomputation and keeps the ordinary message', () => {
    const text = summary({ PUBLISH: 'true', ATTEMPTS: '2' });
    expect(text).toContain(`✅ Version PR created/updated for v${NEXT}`);
    expect(text).toContain('computed 2 times');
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
  const named = (name: string) => steps.find((s) => s.name === name) as Step;

  /**
   * Evaluate a condition made of `a == 'x'` / `a != 'x'` clauses joined by
   * `&&`, as Actions does for step outputs: a missing output is ''.
   */
  function evaluate(condition: string, context: Record<string, string>): boolean {
    return condition.split('||').some((group) =>
      group.split('&&').every((clause) => {
        const match = clause.trim().match(/^([\w.-]+) (==|!=) '([^']*)'$/);
        if (!match) throw new Error(`unsupported clause: ${clause}`);
        const value = context[match[1]] ?? '';
        return match[2] === '==' ? value === match[3] : value !== match[3];
      }),
    );
  }

  /** Evaluate `${{ a || b || c }}`: the first non-empty output, as Actions does. */
  function pick(expression: string, context: Record<string, string>): string {
    const inner = expression.match(/^\$\{\{ (.*) \}\}$/)?.[1];
    if (!inner) throw new Error(`unsupported expression: ${expression}`);
    for (const operand of inner.split('||')) {
      const name = operand.trim();
      if (!/^[\w.-]+$/.test(name)) throw new Error(`unsupported operand: ${name}`);
      if (context[name]) return context[name];
    }
    return '';
  }

  test('one step computes, regenerates and revalidates; publication is gated on it', () => {
    expect(step('version').run).toBe('./scripts/ci/prepare-version-pr.sh');
    expect(steps.some((s) => s.run?.includes('compute-next-version'))).toBe(false);
    expect(steps.some((s) => s.run?.includes('regenerate-release-artifacts'))).toBe(false);
    expect(indexOf('pr_check')).toBe(indexOf('version') + 1);
    expect(indexOf('create_pr')).toBe(indexOf('pr_check') + 1);
    expect(step('pr_check').if).toContain("steps.version.outputs.publish == 'true'");
    expect(step('create_pr').if).toContain("steps.pr_check.outputs.publish == 'true'");
    expect(step('pr_check').run).toBe('./scripts/ci/revalidate-version-pr.sh');
    expect(step('pr_check').env).toMatchObject({
      CANDIDATE_TREE: '${{ steps.version.outputs.candidate_tree }}',
      EXPECTED_BASE_SHA: '${{ steps.version.outputs.base_sha }}',
      FAIL_ON_STALE: 'true',
    });
  });

  test('revalidates the exact local branch before the push retry', () => {
    expect(indexOf('revalidate_retry')).toBeLessThan(indexOf('push_retry'));
    expect(step('revalidate_retry').env).toMatchObject({ EXPECTED_BASE_SHA: '${{ steps.version.outputs.base_sha }}' });
    expect(step('revalidate_retry').env?.CANDIDATE_REF).toContain('refs/heads/release/version-');
    expect(step('push_retry').if).toContain("steps.revalidate_retry.outputs.publish == 'true'");
  });

  describe('changed failure condition: green only after a positive benign no-op', () => {
    const condition = named('Fail if push could not be completed').if as string;
    const failed = { 'steps.create_pr.outcome': 'failure' };

    test.each([
      ['retry revalidation failed (no outputs)', { 'steps.push_retry.outcome': 'skipped' }, true],
      ['retry revalidation skipped (no outputs)', {}, true],
      ['retry revalidation found main stale', { 'steps.revalidate_retry.outputs.benign_noop': 'false' }, true],
      ['retry push failed', { 'steps.revalidate_retry.outputs.benign_noop': 'false', 'steps.push_retry.outcome': 'failure' }, true],
      ['already shipped or equivalent PR open', { 'steps.revalidate_retry.outputs.benign_noop': 'true' }, false],
      ['retry push succeeded', { 'steps.push_retry.outcome': 'success' }, false],
    ])('%s -> fails: %s', (_label, context, fails) => {
      expect(evaluate(condition, { ...failed, ...context })).toBe(fails);
    });

    test('the summary reports a push failure under the same condition', () => {
      expect(named('Generate Version PR Summary').env?.CHECK_FAILED).toBe(
        "${{ steps.pr_check.outcome == 'failure' || steps.verify_published.outcome == 'failure' }}",
      );
      expect(named('Generate Version PR Summary').env?.PUSH_FAILED).toContain(
        "steps.revalidate_retry.outputs.benign_noop != 'true'",
      );
    });
  });

  test.each([
    ['created by create-pull-request', { 'steps.create_pr.outputs.pull-request-number': '11' }, '11'],
    ['recovered by the push retry', { 'steps.push_retry.outputs.pull-request-number': '12' }, '12'],
    ['equivalent, found by the retry revalidation', { 'steps.revalidate_retry.outputs.equivalent_pr': '13' }, '13'],
    ['equivalent, found before publishing', { 'steps.pr_check.outputs.equivalent_pr': '14' }, '14'],
  ])('a PR %s is verified, and review and auto-merge get its number', (_label, context, number) => {
    expect(evaluate(step('verify_published').if as string, context)).toBe(true);
    for (const target of [
      step('verify_published'),
      named('Request CODEOWNER review'),
      named('Enable auto-merge'),
    ]) {
      expect(pick(target.env?.PR_NUMBER as string, context), target.name).toBe(number);
    }
  });

  test('no PR number at all skips verification', () => {
    expect(evaluate(step('verify_published').if as string, {})).toBe(false);
  });

  test('the token reaches the release scripts only under its dedicated name', () => {
    for (const id of ['pr_check', 'revalidate_retry', 'verify_published']) {
      expect(step(id).env?.RELEASE_GH_TOKEN, id).toBe('${{ steps.app-token.outputs.token }}');
      expect(step(id).env?.GH_TOKEN, id).toBeUndefined();
    }
  });

  const TOKEN_REF = /steps\.app-token|secrets\.|github\.token/;
  const BUILD_CODE = /\bbun\b|\bnpm\b|\bnode\b|compute-next-version|regenerate-release-artifacts|prepare-version-pr/;

  test('the step that runs build code references no token at all', () => {
    const prepareStep = step('version') as Step & { with?: Record<string, string> };
    expect(prepareStep.run).toBe('./scripts/ci/prepare-version-pr.sh');
    for (const [key, value] of Object.entries({ ...prepareStep.env, ...prepareStep.with })) {
      expect(String(value), key).not.toMatch(TOKEN_REF);
    }
    expect(JSON.stringify(prepareStep)).not.toMatch(TOKEN_REF);
  });

  test('no token-bearing step runs build code', () => {
    const bearing = steps.filter((st) => TOKEN_REF.test(JSON.stringify({ env: st.env, with: (st as { with?: unknown }).with })));
    expect(bearing.map((st) => st.id ?? st.name)).toEqual(
      expect.arrayContaining(['pr_check', 'revalidate_retry', 'verify_published', 'create_pr']),
    );
    for (const st of bearing) {
      expect(st.run ?? '', st.id ?? st.name).not.toMatch(BUILD_CODE);
    }
  });

  test('every PR, including an equivalent open one, is verified before review and auto-merge', () => {
    const verify = step('verify_published');
    expect(verify.if).toContain("steps.pr_check.outputs.equivalent_pr != ''");
    expect(verify.env?.PR_NUMBER).toContain('steps.pr_check.outputs.equivalent_pr');
    const review = named('Request CODEOWNER review');
    const autoMerge = named('Enable auto-merge');
    expect(indexOf('verify_published')).toBeLessThan(steps.indexOf(review));
    expect(review.if).toContain("steps.verify_published.outputs.own == 'true'");
    expect(review.if).toContain("steps.verify_published.outputs.closed != 'true'");
    expect(autoMerge.if).toBe("steps.verify_published.outputs.ready == 'true'");
    expect(autoMerge.env?.PR_NUMBER).toContain('steps.pr_check.outputs.equivalent_pr');
  });

  test('keeps runs serialised without relying on cancellation', () => {
    expect(workflow.concurrency).toEqual({ group: 'release-version-pr', 'cancel-in-progress': false });
  });
});
