import { realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The only tests that run in an unisolated browser (#1516).
 *
 * An exception is decided by who is running, never by launch options: the
 * project's name, the exact config file, the exact spec file and its tag
 * must all match. A project added under another name, another config that
 * extends the real one, a spec in another directory or `test.use` cannot
 * claim one.
 *
 * This module names no browser-automation package, so the configs can
 * import it without loading Playwright's test runner.
 */

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

/** The only config with unisolated projects. */
const SITE_CONFIG = join(repoRoot, 'playwright.config.ts');

/** Directory of the site config's specs. */
const SITE_SPECS = join(repoRoot, 'e2e');

/**
 * Whether baseline-screenshot tests keep live third-party requests here.
 *
 * macOS visual baselines were captured locally with the web fonts loaded
 * (#839), so tests that compare against a baseline screenshot keep the
 * network off Linux to keep matching them. Linux baselines were captured
 * with third-party hosts blocked (harden-runner egress policy), so
 * isolation does not change them.
 */
export const BASELINES_KEEP_NETWORK = process.platform !== 'linux';

/** Spec files whose tests compare against baseline screenshots. */
export const BASELINE_SPECS: ReadonlySet<string> = new Set([
  'visual-regression.spec.ts',
  'playground-visual.spec.ts',
]);

/** Name of the project that runs the baseline tests unisolated. */
export const BASELINE_PROJECT = 'chromium-baselines';

/** Tag of the tests the baseline exception applies to. */
export const BASELINE_TAG = '@visual';

/**
 * Specs that exist to reach third-party hosts. They skip themselves unless
 * `RUN_EXTERNAL=1`; only then do they get their own unisolated project.
 */
export const EXTERNAL_SPECS: ReadonlySet<string> = new Set(['stackblitz.spec.ts']);

/** Name of the project that runs the external specs, when opted in. */
export const EXTERNAL_PROJECT = 'external';

/**
 * Whether the external specs are opted in: `RUN_EXTERNAL` is exactly `1`.
 *
 * @param env - Environment to read.
 * @returns True only for `RUN_EXTERNAL=1`.
 */
export function isExternalRun(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.RUN_EXTERNAL === '1';
}

/** Whether the external specs were opted in for this run. */
export const RUN_EXTERNAL = isExternalRun();

/** Who is running: the parts of Playwright's `TestInfo` the decision reads. */
export interface RunningTest {
  readonly project: { readonly name: string };
  readonly config: { readonly configFile?: string };
  readonly file: string;
  readonly tags: readonly string[];
}

/**
 * Whether two paths name the same file, following links.
 *
 * @param a - First path.
 * @param b - Second path.
 * @returns True for the same file.
 */
function sameFile(a: string | undefined, b: string): boolean {
  if (a === undefined) return false;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch (err: unknown) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * `testMatch` globs for the only spec files the approved projects run:
 * the file directly in an `e2e` directory, so a copy of an approved file in
 * a subdirectory does not share an unisolated worker. Playwright prefixes
 * `**` to string patterns, so this is not an exact path; the identity
 * check still requires the exact one.
 */
export const BASELINE_SPEC_GLOBS: readonly string[] = [...BASELINE_SPECS].map(
  (spec) => `e2e/${spec}`
);
export const EXTERNAL_SPEC_GLOBS: readonly string[] = [...EXTERNAL_SPECS].map(
  (spec) => `e2e/${spec}`
);

/**
 * Which exception, if any, an identity has. Baseline: the baseline project
 * of the site config, a baseline spec in the site's spec directory, tagged
 * `@visual`, off Linux. External: the external project of the site config,
 * an external spec in the site's spec directory, with `RUN_EXTERNAL=1`.
 *
 * @param running - Who is running.
 * @returns The exception, or undefined when the test must be isolated.
 */
export function unisolatedException(running: RunningTest): 'baseline' | 'external' | undefined {
  if (!sameFile(running.config.configFile, SITE_CONFIG)) return undefined;
  const inSiteSpecs = sameFile(dirname(running.file), SITE_SPECS);
  const name = basename(running.file);
  const project = running.project.name;
  if (
    project === BASELINE_PROJECT &&
    BASELINES_KEEP_NETWORK &&
    inSiteSpecs &&
    BASELINE_SPECS.has(name) &&
    running.tags.includes(BASELINE_TAG)
  ) {
    return 'baseline';
  }
  if (project === EXTERNAL_PROJECT && RUN_EXTERNAL && inSiteSpecs && EXTERNAL_SPECS.has(name)) {
    return 'external';
  }
  return undefined;
}

/** The worker's project and config, as Playwright set them up. */
export interface WorkerIdentity {
  readonly project: { readonly name: string };
  readonly config: { readonly configFile?: string };
}

/** A test's spec file and tags, as Playwright set them up. */
export interface TestIdentity {
  readonly file: string;
  readonly tags: readonly string[];
}

/** Records identities; held by the isolating fixtures only. */
export interface IdentityRecorder {
  /** Snapshots the worker's identity once, from the worker fixture's `WorkerInfo`. */
  readonly worker: (info: WorkerIdentity) => void;
  /** Snapshots a test's identity once, from its auto fixture's `TestInfo`. */
  readonly test: (info: object & TestIdentity) => void;
}

let workerIdentity: WorkerIdentity | undefined;
const testIdentities = new WeakMap<object, TestIdentity>();
let recorderClaimed = false;

/**
 * Hands out the identity recorder, once per process. The isolating
 * fixtures claim it when they load, before any spec code runs; anything
 * that asks later gets an error. Snapshots are taken in automatic
 * fixtures that Playwright sets up before every hook (worker) and before
 * the browser launch and the test body (test), and are frozen copies, so
 * a spec that later changes `test.info()` cannot change its exception.
 *
 * @returns The recorder.
 */
export function claimIdentityRecorder(): IdentityRecorder {
  if (recorderClaimed) throw new Error('the identity recorder is already claimed (#1516)');
  recorderClaimed = true;
  return {
    worker: (info) => {
      workerIdentity ??= Object.freeze({
        project: Object.freeze({ name: info.project.name }),
        config: Object.freeze({ configFile: info.config.configFile }),
      });
    },
    test: (info) => {
      if (testIdentities.has(info)) return;
      testIdentities.set(info, Object.freeze({ file: info.file, tags: Object.freeze([...info.tags]) }));
    },
  };
}

/**
 * The exception of a running test or hook, from the recorded snapshots
 * only. A hook (`beforeAll`, `afterAll`), a spec without the isolating
 * fixtures or a worker without a recorded identity has none.
 *
 * @param info - The object `test.info()` returned; only its identity is used.
 * @returns The exception, or undefined.
 */
export function exceptionOf(info: unknown): 'baseline' | 'external' | undefined {
  if (workerIdentity === undefined || typeof info !== 'object' || info === null) return undefined;
  const test = testIdentities.get(info);
  return test === undefined ? undefined : unisolatedException({ ...workerIdentity, ...test });
}

/**
 * Matches the grep title of a test without the baseline tag, so the
 * baseline project, which runs only the baseline spec files, leaves those
 * tests to the isolated project.
 */
export const NOT_BASELINE_TAG = /^(?![\s\S]*@visual(?=\s|$))/;

/**
 * Escapes text for use in a regular expression.
 *
 * @param text - Literal text.
 * @returns The text with every regex metacharacter escaped.
 */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches Playwright's grep title (project, file path relative to the test
 * directory, describe titles, test title and tags, space-separated) of a
 * test the baseline exception applies to: in a baseline spec file at the
 * top of the test directory, tagged `@visual`.
 */
export const BASELINE_TEST = new RegExp(
  `(?:^|\\s)(?:${[...BASELINE_SPECS].map(escapeRegExp).join('|')})\\s(?:.*\\s)?${BASELINE_TAG}(?=\\s|$)`
);
