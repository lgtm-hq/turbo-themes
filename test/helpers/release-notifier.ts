import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseWorkflow } from './ci-cache-safety/parse';
import { isRecord } from './ci-cache-safety/records';
import type { Job } from './ci-cache-safety/types';

// The release lanes of issue #1344 and the lgtm-ci notifier each one calls.
// Everything else the tests check (the notifier job, its producers, keys,
// pins and permissions) is read from the workflow files themselves.

export const WORKFLOWS = join(__dirname, '../../.github/workflows');
export const DOCS = join(__dirname, '../../docs');

const LGTM_CI = 'lgtm-hq/lgtm-ci/.github/workflows/';

/** lgtm-ci's two notifiers and the tracking-key prefix each one files under. */
export const Notifier = {
  /** Keyed by tag; closes the tag's issue when every channel succeeds. */
  Tag: { reusable: `${LGTM_CI}reusable-release-failure-notifier.yml`, prefix: 'release-failure' },
  /** Keyed by branch; files on failure only, never closes. */
  Branch: { reusable: `${LGTM_CI}reusable-main-failure-notifier.yml`, prefix: 'main-workflow-failure' },
} as const;
export type Notifier = (typeof Notifier)[keyof typeof Notifier];

// release-version-pr.yml is not a lane here: lgtm-ci's version PR reusable
// reports its own failures (#1526).
export const LANES = [
  { file: 'release-auto-tag.yml', notifier: Notifier.Branch },
  { file: 'release-publish-pr.yml', notifier: Notifier.Tag },
  { file: 'publish-npm.yml', notifier: Notifier.Tag },
  { file: 'publish-python.yml', notifier: Notifier.Tag },
  { file: 'publish-gem.yml', notifier: Notifier.Tag },
] as const;

export interface NotifierJob extends Job {
  if?: string;
  with?: Record<string, unknown>;
  'continue-on-error'?: unknown;
}

export interface Lane {
  file: string;
  raw: string;
  workflowPermissions: unknown;
  jobs: Record<string, NotifierJob>;
  /** Id of the one job that calls an lgtm-ci failure notifier. */
  notifierId: string;
  notifier: NotifierJob;
  /** Every other job of the workflow. */
  producers: string[];
}

const isNotifierCall = (job: Job): boolean =>
  Object.values(Notifier).some((n) => (job.uses ?? '').startsWith(`${n.reusable}@`));

/** Loads a lane's workflow; throws unless it has exactly one notifier job. */
export function loadLane(file: string): Lane {
  const raw = readFileSync(join(WORKFLOWS, file), 'utf8');
  const { wf, problems } = parseWorkflow(file, raw);
  if (problems.length > 0) throw new Error(problems.join('\n'));
  const jobs = (wf.jobs ?? {}) as Record<string, NotifierJob>;
  const ids = Object.keys(jobs).filter((id) => isNotifierCall(jobs[id]));
  if (ids.length !== 1) throw new Error(`${file}: expected one notifier job, found ${ids.length}`);
  const [notifierId] = ids;
  return {
    file,
    raw,
    workflowPermissions: wf.permissions,
    jobs,
    notifierId,
    notifier: jobs[notifierId],
    producers: Object.keys(jobs).filter((id) => id !== notifierId),
  };
}

/** The workflow-key a lane passes: its file name without the extension. */
export const laneKey = (file: string): string => basename(file, '.yml');

/** The lgtm-ci pins of every workflow in the repository, as `<sha> # <version>`. */
export function lgtmCiPins(): Set<string> {
  const pins = new Set<string>();
  for (const file of readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f))) {
    const text = readFileSync(join(WORKFLOWS, file), 'utf8');
    for (const m of text.matchAll(/lgtm-hq\/lgtm-ci\/[^@\s]+@([0-9a-f]{40}) # (v\d+\.\d+\.\d+)/g)) {
      pins.add(`${m[1]} # ${m[2]}`);
    }
  }
  return pins;
}

/** `needs` context in which every producer has `result`, except those in `overrides`. */
export function needsWith(
  producers: string[],
  result: string,
  overrides: Record<string, { result?: string; outputs?: Record<string, string> }> = {},
): Record<string, unknown> {
  const needs: Record<string, unknown> = {};
  for (const id of producers) needs[id] = { result, outputs: {}, ...overrides[id] };
  return needs;
}

/** Results of the channels a notifier passes, parsed from its rendered `channels` input. */
export function channelResults(rendered: string): Record<string, string> {
  const parsed: unknown = JSON.parse(rendered);
  if (!isRecord(parsed)) throw new Error('channels is not an object keyed by job');
  const results: Record<string, string> = {};
  for (const [id, value] of Object.entries(parsed)) {
    results[id] = isRecord(value) ? String(value.result) : 'unreadable';
  }
  return results;
}
