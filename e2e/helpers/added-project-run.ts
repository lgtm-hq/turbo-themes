import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync,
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

/** Per-test timeout in the child run; a probe that hangs fails here. */
const CHILD_TEST_TIMEOUT_MS = 10_000;

/** When the child run is interrupted (SIGINT still prints the report). */
const INTERRUPT_AFTER_MS = 22_000;

/** When an interrupted child run that did not exit is killed. */
const KILL_AFTER_MS = 26_000;

interface JsonResult {
  status: string;
  error?: { message?: string };
}

interface JsonSuite {
  suites?: JsonSuite[];
  specs?: { title: string; tests: { results: JsonResult[] }[] }[];
}

/** The parts of Playwright's JSON report the caller reads. */
export interface ChildReport {
  stats?: { expected: number; unexpected: number; flaky: number; skipped: number };
  suites?: JsonSuite[];
  errors?: { message?: string }[];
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
 * Runs Playwright in a prepared directory and returns its JSON report.
 *
 * Without isolation a probe can hang, so each child test has its own
 * timeout and the whole run is interrupted well within the caller's test
 * timeout. A run that was interrupted or gave no report comes back with an
 * error saying so, and the last lines of its output.
 *
 * @param run - What to run.
 * @param dir - Prepared directory.
 * @param args - Playwright arguments after `test`.
 * @returns The child run's report.
 */
async function runChild(run: ChildRun, dir: string, args: readonly string[]): Promise<ChildReport> {
  const reportFile = join(dir, 'report.json');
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
  let interrupted = false;
  const interrupt = setTimeout(() => {
    interrupted = true;
    child.kill('SIGINT');
  }, INTERRUPT_AFTER_MS);
  const kill = setTimeout(() => child.kill('SIGKILL'), KILL_AFTER_MS);
  await once(child, 'close');
  clearTimeout(interrupt);
  clearTimeout(kill);
  try {
    // A written report means every test finished; an interrupt that came
    // while the process was still exiting does not change the results.
    const report: ChildReport = JSON.parse(readFileSync(reportFile, 'utf8'));
    return report;
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    const why = interrupted
      ? `interrupted after ${INTERRUPT_AFTER_MS / 1000} s before it finished (a probe hung or the machine is overloaded)`
      : `gave no report (${reason})`;
    return { errors: [{ message: `child run ${why}. Output: ${output}` }] };
  }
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
