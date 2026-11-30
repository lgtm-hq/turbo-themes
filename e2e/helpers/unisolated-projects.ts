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
 * Whether a project of a run may launch its browser unisolated at all:
 * one of the two approved projects of the site config, under its
 * condition. Used where only the project is known (a worker).
 *
 * @param project - Project name.
 * @param configFile - Path of the run's config file.
 * @returns True for an approved project.
 */
export function isUnisolatedProject(project: string, configFile: string | undefined): boolean {
  if (!sameFile(configFile, SITE_CONFIG)) return false;
  return (
    (project === BASELINE_PROJECT && BASELINES_KEEP_NETWORK) ||
    (project === EXTERNAL_PROJECT && RUN_EXTERNAL)
  );
}

/**
 * Which exception, if any, a running test has. Baseline: the baseline
 * project, a baseline spec in the site's spec directory, tagged `@visual`,
 * off Linux. External: the external project, an external spec in the
 * site's spec directory, with `RUN_EXTERNAL=1`.
 *
 * @param running - The running test.
 * @returns The exception, or undefined when the test must be isolated.
 */
export function unisolatedException(running: RunningTest): 'baseline' | 'external' | undefined {
  if (!isUnisolatedProject(running.project.name, running.config.configFile)) return undefined;
  const inSiteSpecs = sameFile(dirname(running.file), SITE_SPECS);
  const name = basename(running.file);
  if (
    running.project.name === BASELINE_PROJECT &&
    inSiteSpecs &&
    BASELINE_SPECS.has(name) &&
    running.tags.includes(BASELINE_TAG)
  ) {
    return 'baseline';
  }
  if (running.project.name === EXTERNAL_PROJECT && inSiteSpecs && EXTERNAL_SPECS.has(name)) {
    return 'external';
  }
  return undefined;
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
 * Matches Playwright's grep title (project, file path, describe titles,
 * test title and tags, space-separated) of a test the baseline exception
 * applies to: in a baseline spec file and tagged `@visual`.
 */
export const BASELINE_TEST = new RegExp(
  `(?:^|[\\s/\\\\])(?:${[...BASELINE_SPECS].map(escapeRegExp).join('|')})\\s(?:.*\\s)?${BASELINE_TAG}(?=\\s|$)`
);
