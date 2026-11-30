import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Runs specs in a project added to a Playwright config (#1516), the way a
 * config change could add a project with its own `testDir`. The specs and
 * a config that extends the real one go in a temporary directory; a child
 * Playwright run executes them with a scrubbed environment.
 */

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
  /** Spec and helper files of the added project, by file name. */
  readonly specs: Readonly<Record<string, string>>;
}

/**
 * Environment for the child run: only what it needs, so no `GIT_*`, `CI`
 * or Playwright worker variables leak in.
 *
 * @returns The child's environment.
 */
function scrubbedEnv(): NodeJS.ProcessEnv {
  const keep = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'PLAYWRIGHT_BROWSERS_PATH', 'SystemRoot'];
  return {
    ...Object.fromEntries(
      keep.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]])
    ),
    PLAYWRIGHT_SKIP_SERVER: '1',
    FORCE_COLOR: '0',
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
  // `test`, so the examples config's `**/test/**` testMatch finds the specs.
  const testDir = join(dir, 'test');
  mkdirSync(testDir);
  for (const [file, source] of Object.entries(run.specs)) {
    writeFileSync(join(testDir, file), source);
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
      '    ...(base.projects ?? []),',
      `    { name: 'added', testDir: ${JSON.stringify(testDir)} },`,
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
    const child = spawn(
      process.execPath,
      [
        run.cli,
        'test',
        `--config=${configFile}`,
        '--project=added',
        '--reporter=json',
        '--fully-parallel',
        '--workers=2',
        `--timeout=${CHILD_TEST_TIMEOUT_MS}`,
      ],
      { cwd: dir, env: scrubbedEnv(), stdio: ['ignore', 'pipe', 'ignore'] }
    );
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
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
    const hung = interrupted
      ? [{ message: 'child run interrupted: a probe hung, so the browser is not isolated' }]
      : [];
    try {
      const report: AddedProjectReport = JSON.parse(stdout);
      return { ...report, errors: [...hung, ...(report.errors ?? [])] };
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        errors: [...hung, { message: `child run gave no report (${reason}): ${stdout.slice(0, 500)}` }],
      };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
