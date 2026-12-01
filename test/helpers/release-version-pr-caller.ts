import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { isRecord } from './ci-cache-safety/records';

// Typed, validated view of .github/workflows/release-version-pr.yml, the
// caller of lgtm-ci's reusable-release-version-pr.yml (#1526). Checked at
// runtime instead of cast, so a structural change fails with a clear message.

export const ROOT = join(__dirname, '../..');
export const CALLER_FILE = '.github/workflows/release-version-pr.yml';
export const REUSABLE = 'lgtm-hq/lgtm-ci/.github/workflows/reusable-release-version-pr.yml';

export interface CallerJob {
  id: string;
  uses: string;
  permissions: Record<string, string>;
  with: Record<string, string | boolean>;
  secrets: Record<string, string>;
}

export interface VersionPrCaller {
  raw: string;
  on: Record<string, unknown>;
  permissions: unknown;
  concurrency: { group: string; 'cancel-in-progress': boolean };
  jobs: CallerJob[];
}

/** An optional mapping of a job: absent is empty, anything else must match `isT`. */
function recordOf<T>(value: unknown, isT: (v: unknown) => v is T, what: string): Record<string, T> {
  if (value === undefined) return {};
  if (!isRecord(value) || !Object.values(value).every(isT)) throw new Error(`${CALLER_FILE}: unexpected ${what}`);
  return value as Record<string, T>;
}

const isString = (v: unknown): v is string => typeof v === 'string';
const isInput = (v: unknown): v is string | boolean => typeof v === 'string' || typeof v === 'boolean';

/** Loads the caller and validates the parts the tests read. */
export function loadVersionPrCaller(): VersionPrCaller {
  const raw = readFileSync(join(ROOT, CALLER_FILE), 'utf8');
  const parsed: unknown = load(raw);
  if (!isRecord(parsed) || !isRecord(parsed.on) || !isRecord(parsed.jobs)) {
    throw new Error(`${CALLER_FILE}: expected on and jobs`);
  }
  const { concurrency } = parsed;
  if (
    !isRecord(concurrency) ||
    typeof concurrency.group !== 'string' ||
    typeof concurrency['cancel-in-progress'] !== 'boolean'
  ) {
    throw new Error(`${CALLER_FILE}: expected concurrency.group and cancel-in-progress`);
  }
  const jobs = Object.entries(parsed.jobs).map(([id, job]): CallerJob => {
    if (!isRecord(job) || typeof job.uses !== 'string') throw new Error(`${CALLER_FILE}: job ${id} is not a call`);
    return {
      id,
      uses: job.uses,
      permissions: recordOf(job.permissions, isString, `permissions of ${id}`),
      with: recordOf(job.with, isInput, `inputs of ${id}`),
      secrets: recordOf(job.secrets, isString, `secrets of ${id}`),
    };
  });
  return {
    raw,
    on: parsed.on,
    permissions: parsed.permissions,
    concurrency: { group: concurrency.group, 'cancel-in-progress': concurrency['cancel-in-progress'] },
    jobs,
  };
}

/** A string input of the job that runs the version-update hook. */
function hookInput(caller: VersionPrCaller, name: string): string {
  const jobs = caller.jobs.filter((job) => 'version-update-script' in job.with);
  if (jobs.length !== 1) throw new Error(`${CALLER_FILE}: expected one job with version-update-script, found ${jobs.length}`);
  const value = jobs[0].with[name];
  if (typeof value !== 'string') throw new Error(`${CALLER_FILE}: expected ${name} on job ${jobs[0].id}`);
  return value;
}

/** The repository-relative path of the version-update hook script. */
export function hookScript(caller: VersionPrCaller = loadVersionPrCaller()): string {
  return hookInput(caller, 'version-update-script');
}

/** The one place the files the version-update hook may change are listed. */
export function hookAllowedPaths(caller: VersionPrCaller = loadVersionPrCaller()): string[] {
  return hookInput(caller, 'hook-allowed-paths')
    .split('\n')
    .filter((line) => line !== '');
}
