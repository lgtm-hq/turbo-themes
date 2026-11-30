import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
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
 * Runs specs in projects added to a Playwright config (#1516), the way a
 * config change could add a project with its own `testDir`. The specs and
 * a config that extends the real one go in a temporary directory; a child
 * Playwright run executes them with a scrubbed environment.
 *
 * Three projects are added, each with its own directory under `test/`:
 * `added`, and two that take the names of the approved unisolated
 * projects with `launchOptions: {}`, which must not get their exception.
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
export interface AddedProjectReport {
  stats?: { expected: number; unexpected: number; flaky: number; skipped: number };
  suites?: JsonSuite[];
  errors?: { message?: string }[];
}

/** What to run and where Playwright and the repository are. */
export interface AddedProjectRun {
  /** Repository root; its `node_modules` is linked into the temporary directory. */
  readonly repoRoot: string;
  /** Repository-relative path of the config the project is added to. */
  readonly config: string;
  /** Path of the Playwright CLI script. */
  readonly cli: string;
  /** Spec and helper files by path under `test/`; `__REPO__` becomes `repoRoot`. */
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
 * Writes the added project and the config that adds it.
 *
 * @param dir - Temporary directory.
 * @param run - What to run.
 * @returns Path of the config file.
 */
function writeProject(dir: string, run: AddedProjectRun): string {
  // The specs resolve the Playwright test package through this link, to
  // the same module the config loads.
  symlinkSync(join(run.repoRoot, 'node_modules'), join(dir, 'node_modules'), 'junction');
  // ES modules, like the repository, so the real config loads as it does there.
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }\n');
  // `test`, so the examples config's `**/test/**` testMatch finds the specs.
  const testDir = join(dir, 'test');
  for (const { dir: projectDir } of ADDED_PROJECTS) {
    mkdirSync(join(testDir, projectDir), { recursive: true });
  }
  for (const [file, source] of Object.entries(run.specs)) {
    mkdirSync(dirname(join(testDir, file)), { recursive: true });
    writeFileSync(join(testDir, file), source.replaceAll('__REPO__', run.repoRoot));
  }
  const configFile = join(dir, 'added-project.config.ts');
  writeFileSync(
    configFile,
    [
      `import base from ${JSON.stringify(join(run.repoRoot, run.config))};`,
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
  return configFile;
}

/**
 * Runs the added project and returns Playwright's JSON report.
 *
 * Without isolation a probe can hang, so each child test has its own
 * timeout and the whole run is interrupted well within the caller's test
 * timeout. A run that was interrupted or gave no report comes back with
 * an error saying so.
 *
 * @param run - What to run.
 * @returns The child run's report.
 */
export async function runAddedProject(run: AddedProjectRun): Promise<AddedProjectReport> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'turbo-isolation-')));
  try {
    const configFile = writeProject(dir, run);
    const reportFile = join(dir, 'report.json');
    const child = spawn(
      process.execPath,
      [
        run.cli,
        'test',
        `--config=${configFile}`,
        // JSON to a file for the result, line to stdout for diagnostics.
        '--reporter=json,line',
        '--fully-parallel',
        '--workers=2',
        `--timeout=${CHILD_TEST_TIMEOUT_MS}`,
      ],
      {
        cwd: dir,
        // RUN_EXTERNAL=1, so the impersonated external project's condition holds.
        env: scrubbedEnv({ RUN_EXTERNAL: '1', PLAYWRIGHT_JSON_OUTPUT_FILE: reportFile }),
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    let interrupted = false;
    const interrupt = setTimeout(() => {
      interrupted = true;
      child.kill('SIGINT');
    }, INTERRUPT_AFTER_MS);
    const kill = setTimeout(() => child.kill('SIGKILL'), KILL_AFTER_MS);
    await once(child, 'close');
    clearTimeout(interrupt);
    clearTimeout(kill);
    // The last lines of the line reporter name the test that was running.
    const output = `${stdout.slice(-1500)}\n${stderr.slice(-1500)}`;
    const hung = interrupted
      ? [
          {
            message:
              `child run interrupted after ${INTERRUPT_AFTER_MS / 1000} s: a probe hung or ` +
              `the machine is overloaded. Output: ${output}`,
          },
        ]
      : [];
    try {
      const report: AddedProjectReport = JSON.parse(readFileSync(reportFile, 'utf8'));
      return { ...report, errors: [...hung, ...(report.errors ?? [])] };
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      return { errors: [...hung, { message: `child run gave no report (${reason}). Output: ${output}` }] };
    }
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
