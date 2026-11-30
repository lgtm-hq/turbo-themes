import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Child Playwright runs for the runtime isolation tests (#1516), in a
 * temporary directory with a scrubbed environment and `RUN_EXTERNAL=1`.
 *
 * - `runAddedProject`: three projects added to an isolated config, each
 *   with its own directory under `test/`: `added`, and two that take the
 *   names of the approved unisolated projects with `launchOptions: {}`,
 *   which must not get their exception.
 * - `runSiteCopy`: a copy of the site config and its `e2e` helpers (no
 *   specs, no snapshots), where the copy's own config and spec paths are
 *   the approved ones, so a test can hold a real exception.
 */

/** Added projects: name, directory under `test/`, extra `use`. */
const ADDED_PROJECTS = [
  { name: 'added', dir: 'added', use: '{}' },
  { name: 'chromium-baselines', dir: 'forged-baseline', use: '{ launchOptions: {} }' },
  { name: 'external', dir: 'forged-external', use: '{ launchOptions: {} }' },
];

/**
 * Per-test timeout in the child run. A probe that hangs already fails at
 * its own 2 s timeout and its sub-second assertion; this bounds a child
 * test that launches its own browsers on a loaded machine (10 s was
 * exceeded at a load average of about 200).
 */
const CHILD_TEST_TIMEOUT_MS = 20_000;

/**
 * Budgets of a child run, measured separately:
 * - its tests must finish (the JSON report is written) within
 *   `FINISH_BUDGET_MS`. A probe that hangs inside a test already fails at
 *   the child's per-test timeout, and each refusal is asserted to take
 *   under a second, so this budget only bounds a whole run on a slow
 *   machine: 40 s, about twice the slowest group measured under load
 *   (22 s);
 * - its process must then exit by itself within `EXIT_BUDGET_MS` of the
 *   report: 8 s, against about 100 ms measured for a normal exit.
 * Measuring exit time from the report keeps a slow but finished run from
 * being blamed for a hang, and the exit budget is always fully available.
 * A child that has to be stopped for either reason fails the run, with
 * both measured times, whatever its tests reported.
 */
const FINISH_BUDGET_MS = 40_000;
const EXIT_BUDGET_MS = 8_000;

/** Time a stopped child gets to exit after SIGINT, before SIGKILL. */
const KILL_GRACE_MS = 2_000;

/**
 * Test timeout for a test that starts one child run: the longest a child
 * run can take (finish, exit and kill budgets) plus margin. Applied with
 * `test.setTimeout` by the tests that start child runs only.
 */
export const CHILD_RUN_TEST_TIMEOUT_MS = FINISH_BUDGET_MS + EXIT_BUDGET_MS + KILL_GRACE_MS + 10_000;

/** How often the runner looks for the report. */
const POLL_MS = 100;

interface JsonResult {
  status: string;
  error?: { message?: string };
}

interface JsonSuite {
  suites?: JsonSuite[];
  specs?: { title: string; tests: { results: JsonResult[] }[] }[];
}

/** The parts of Playwright's JSON report the caller reads, plus timing. */
export interface ChildReport {
  stats?: { expected: number; unexpected: number; flaky: number; skipped: number };
  suites?: JsonSuite[];
  errors?: { message?: string }[];
  /** When the tests finished (report written) and the process exited, in ms. */
  timing?: { finishedMs?: number; exitedMs: number };
}

/**
 * Narrows a value to a plain record.
 *
 * @param value - Any value.
 * @returns True for a non-null object that is not an array. An array is an
 *   object too, and every optional field reads as absent on it, so `[]` would
 *   otherwise pass as an empty suite, spec, test, result or error.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether a value is undefined or an array whose every element passes.
 *
 * @param value - Any value.
 * @param each - Check for one element.
 * @returns True when valid.
 */
function optionalArrayOf(value: unknown, each: (item: unknown) => boolean): boolean {
  return value === undefined || (Array.isArray(value) && value.every(each));
}

/**
 * Whether a value is an error entry: an object with an optional string message.
 *
 * @param value - Any value.
 * @returns True for an error entry.
 */
function isErrorEntry(value: unknown): boolean {
  return isRecord(value) && (value.message === undefined || typeof value.message === 'string');
}

/**
 * Whether a value is a suite of the JSON report, all the way down.
 *
 * @param value - Any value.
 * @returns True for a suite.
 */
function isSuite(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const isResult = (result: unknown): boolean =>
    isRecord(result) &&
    typeof result.status === 'string' &&
    (result.error === undefined || isErrorEntry(result.error));
  const isTest = (test: unknown): boolean =>
    isRecord(test) && Array.isArray(test.results) && test.results.every(isResult);
  const isSpec = (spec: unknown): boolean =>
    isRecord(spec) && typeof spec.title === 'string' && Array.isArray(spec.tests) && spec.tests.every(isTest);
  return optionalArrayOf(value.suites, isSuite) && optionalArrayOf(value.specs, isSpec);
}

/**
 * Narrows a parsed JSON report to the shape the caller reads, checking
 * every nested suite, spec, test, result and error.
 *
 * @param value - Parsed JSON.
 * @returns True for a report.
 */
export function isChildReport(value: unknown): value is ChildReport {
  if (!isRecord(value)) return false;
  const { stats } = value;
  const statsOk =
    stats === undefined ||
    (isRecord(stats) &&
      ['expected', 'unexpected', 'flaky', 'skipped'].every((key) => typeof stats[key] === 'number'));
  return statsOk && optionalArrayOf(value.suites, isSuite) && optionalArrayOf(value.errors, isErrorEntry);
}

/** What to run and where Playwright and the repository are. */
export interface ChildRun {
  /** Repository root; its `node_modules` is linked into the temporary directory. */
  readonly repoRoot: string;
  /** Path of the Playwright CLI script. */
  readonly cli: string;
  /** Spec and helper files by path; `'__REPO__/…'` specifiers become repository paths. */
  readonly specs: Readonly<Record<string, string>>;
}

/**
 * Environment for a child run: only what it needs, so no `GIT_*`, `CI`
 * or Playwright worker variables leak in.
 *
 * @param extra - Variables to set on top.
 * @returns The child's environment.
 */
function scrubbedEnv(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const keep = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'PLAYWRIGHT_BROWSERS_PATH', 'SystemRoot'];
  return {
    ...Object.fromEntries(
      keep.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]])
    ),
    PLAYWRIGHT_SKIP_SERVER: '1',
    FORCE_COLOR: '0',
    ...extra,
  };
}

/**
 * Failure messages of a JSON report, by spec title.
 *
 * @param suites - Report suites.
 * @returns One line per result that did not pass.
 */
export function failures(suites: readonly JsonSuite[] = []): string[] {
  return suites.flatMap((suite) => [
    ...failures(suite.suites),
    ...(suite.specs ?? []).flatMap((spec) =>
      spec.tests.flatMap((t) =>
        t.results
          .filter((result) => result.status !== 'passed')
          .map((result) => {
            const message = result.error?.message?.split('\n').slice(0, 6).join(' | ');
            return `${spec.title}: ${message ?? result.status}`;
          })
      )
    ),
  ]);
}

/**
 * Turns `'__REPO__/a/b'` import specifiers into string literals of the
 * repository path, written with `JSON.stringify`, so backslashes in a
 * Windows path stay path separators instead of escapes.
 *
 * @param source - Spec source.
 * @param repoRoot - Repository root.
 * @returns The source with real specifiers.
 */
export function resolveRepoImports(source: string, repoRoot: string): string {
  return source.replace(/(['"])__REPO__\/([^'"]*)\1/g, (_match, _quote, rest: string) =>
    JSON.stringify(join(repoRoot, ...rest.split('/')))
  );
}

/**
 * Prepares a temporary directory: the repository's `node_modules` (so
 * specs and config load the same Playwright module) and ES modules, like
 * the repository.
 *
 * @param run - What to run.
 * @returns The directory.
 */
function prepare(run: ChildRun): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'turbo-isolation-')));
  symlinkSync(join(run.repoRoot, 'node_modules'), join(dir, 'node_modules'), 'junction');
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }\n');
  return dir;
}

/**
 * Writes files under a directory.
 *
 * @param root - Directory.
 * @param files - Contents by relative path.
 * @param repoRoot - Repository root, for `'__REPO__/…'` specifiers.
 */
function writeFiles(root: string, files: Readonly<Record<string, string>>, repoRoot: string): void {
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), resolveRepoImports(source, repoRoot));
  }
}

/**
 * Runs Playwright in a prepared directory and returns its JSON report, with
 * the finish and exit budgets described at `FINISH_BUDGET_MS`. A run that
 * did not finish, gave no report, or did not exit by itself in time comes
 * back with an error saying so and the last lines of its output.
 *
 * @param run - What to run.
 * @param dir - Prepared directory.
 * @param args - Playwright arguments after `test`.
 * @returns The child run's report.
 */
async function runChild(run: ChildRun, dir: string, args: readonly string[]): Promise<ChildReport> {
  const reportFile = join(dir, 'report.json');
  const started = Date.now();
  const child = spawn(
    process.execPath,
    [run.cli, 'test', ...args, '--reporter=json,line', `--timeout=${CHILD_TEST_TIMEOUT_MS}`],
    {
      cwd: dir,
      env: scrubbedEnv({ RUN_EXTERNAL: '1', PLAYWRIGHT_JSON_OUTPUT_FILE: reportFile }),
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let output = '';
  const collect = (chunk: string): void => {
    output = (output + chunk).slice(-3000);
  };
  child.stdout.setEncoding('utf8').on('data', collect);
  child.stderr.setEncoding('utf8').on('data', collect);
  let finishedMs: number | undefined;
  let stopped: 'unfinished' | 'no-exit' | undefined;
  const stop = (why: typeof stopped): void => {
    stopped = why;
    child.kill('SIGINT');
    setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS).unref();
  };
  const watch = setInterval(() => {
    const elapsed = Date.now() - started;
    if (finishedMs === undefined && existsSync(reportFile)) finishedMs = elapsed;
    if (stopped !== undefined) return;
    if (finishedMs === undefined && elapsed >= FINISH_BUDGET_MS) stop('unfinished');
    else if (finishedMs !== undefined && elapsed - finishedMs >= EXIT_BUDGET_MS) stop('no-exit');
  }, POLL_MS);
  await once(child, 'close');
  clearInterval(watch);
  const exitedMs = Date.now() - started;
  const timing = { finishedMs, exitedMs };
  const seconds = (ms: number | undefined): string => `${((ms ?? 0) / 1000).toFixed(1)} s`;
  const times = `tests finished ${finishedMs === undefined ? 'never' : `at ${seconds(finishedMs)}`}, process stopped at ${seconds(exitedMs)}`;
  // A child that had to be stopped always fails the run.
  const forced =
    stopped === 'unfinished'
      ? `child run did not finish within ${seconds(FINISH_BUDGET_MS)} and was stopped (${times})`
      : stopped === 'no-exit'
        ? `child run did not exit by itself within ${seconds(EXIT_BUDGET_MS)} of finishing its tests (a hang at shutdown; ${times})`
        : undefined;
  const failure = (message: string): ChildReport => ({
    errors: [{ message: `${forced === undefined ? '' : `${forced}. `}${message}` }],
    timing,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(reportFile, 'utf8'));
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return failure(`child run gave no report (${reason}). Output: ${output}`);
  }
  if (!isChildReport(parsed)) return failure(`child run report has an unexpected shape. Output: ${output}`);
  const report: ChildReport = { ...parsed, timing };
  if (forced === undefined) return report;
  return { ...report, errors: [...(report.errors ?? []), { message: forced }] };
}

/**
 * Runs specs in three projects added to an isolated config.
 *
 * @param run - What to run; specs by path under `test/`.
 * @param config - Repository-relative path of the config.
 * @returns The child run's report.
 */
export async function runAddedProject(run: ChildRun, config: string): Promise<ChildReport> {
  const dir = prepare(run);
  try {
    // `test`, so the examples config's `**/test/**` testMatch finds the specs.
    const testDir = join(dir, 'test');
    for (const { dir: projectDir } of ADDED_PROJECTS) mkdirSync(join(testDir, projectDir), { recursive: true });
    writeFiles(testDir, run.specs, run.repoRoot);
    const configFile = join(dir, 'added-project.config.ts');
    writeFileSync(
      configFile,
      [
        `import base from ${JSON.stringify(join(run.repoRoot, config))};`,
        'export default {',
        '  ...base,',
        '  webServer: undefined,',
        '  projects: [',
        ...ADDED_PROJECTS.map(
          ({ name, dir: projectDir, use }) =>
            `    { name: '${name}', testDir: ${JSON.stringify(join(testDir, projectDir))}, use: ${use} },`
        ),
        '  ],',
        '};',
      ].join('\n')
    );
    return await runChild(run, dir, [`--config=${configFile}`, '--fully-parallel', '--workers=2']);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * Runs specs in a copy of the site config, one worker, in file order.
 *
 * @param run - What to run; specs by path under the copy (`e2e/…`).
 * @param projects - Projects of the site config to run.
 * @returns The child run's report.
 */
export async function runSiteCopy(run: ChildRun, projects: readonly string[]): Promise<ChildReport> {
  const dir = prepare(run);
  try {
    cpSync(join(run.repoRoot, 'playwright.config.ts'), join(dir, 'playwright.config.ts'));
    cpSync(join(run.repoRoot, 'e2e'), join(dir, 'e2e'), {
      recursive: true,
      filter: (source) => !/(?:^|[\\/])snapshots$/.test(source) && !source.endsWith('.spec.ts'),
    });
    writeFiles(dir, run.specs, run.repoRoot);
    const selected = projects.map((project) => `--project=${project}`);
    return await runChild(run, dir, ['--config=playwright.config.ts', ...selected, '--workers=1']);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * Lists the projects a config defines under an environment, from a child
 * `--list` run.
 *
 * @param repoRoot - Repository root (the child's working directory).
 * @param config - Repository-relative path of the config.
 * @param cli - Path of the Playwright CLI script.
 * @param env - Variables to set on top of the scrubbed environment.
 * @returns Project names.
 */
export async function listProjects(
  repoRoot: string,
  config: string,
  cli: string,
  env: Readonly<Record<string, string>>
): Promise<string[]> {
  const child = spawn(
    process.execPath,
    [cli, 'test', `--config=${config}`, '--list', '--reporter=json'],
    { cwd: repoRoot, env: scrubbedEnv(env), stdio: ['ignore', 'pipe', 'ignore'] }
  );
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  await once(child, 'close');
  const report: { config?: { projects?: { name: string }[] } } = JSON.parse(stdout);
  return (report.config?.projects ?? []).map(({ name }) => name);
}
