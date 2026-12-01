import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { parseWorkflow } from './helpers/ci-cache-safety/parse';
import { allowedEndpoints, usesOf } from './helpers/ci-cache-safety/steps';
import type { Step } from './helpers/ci-cache-safety/types';
import { type JobStatus, jobRuns } from './helpers/gha-expression';
import { stepsContext } from './helpers/release-workflow';

// Issue #1535: the Codecov upload in the "Coverage & Reporting" job needs
// hosts that were missing from the job's egress allowlist. A blocked host
// either fails at once or makes each curl wait out its connect timeout, which
// hung the job until its 45-minute limit. These tests pin the hosts the
// upload needs, a step timeout well below that hang, and that the steps which
// only need the local coverage report still run after a failed upload.

const FILE = 'quality-ci-main.yml';
const JOB = 'reporting';
const UPLOAD_ACTION = 'codecov/codecov-action';
const TEST_SCRIPT = './scripts/local/build.sh';

/**
 * Hosts the pinned Codecov action contacts with this job's inputs, read from
 * its `dist/codecov.sh` and the CLI it downloads, and whether each is on the
 * job's allowlist. Re-read them when the pin below changes.
 */
const READ_FROM = `${UPLOAD_ACTION}@303a32d7a59b442fa8d48b6a1cc6825c09c847a5`;
const UPLOAD_HOSTS = [
  {
    host: 'cli.codecov.io:443',
    isListed: true,
    reason: 'CLI binary, its version lookup, SHA256SUM and SHA256SUM.sig (approved in #1535)',
  },
  {
    host: 'keybase.io:443',
    isListed: false,
    reason: 'PGP key that verifies the CLI signature; awaiting maintainer approval',
  },
  {
    host: 'ingest.codecov.io:443',
    isListed: false,
    reason: 'endpoint upload-coverage posts the report to; awaiting maintainer approval',
  },
] as const;

/** curl in the action runs with `--retry 5`; a blocked connect was seen to take ~133 s per attempt. */
const CURL_ATTEMPTS = 6;
const BLOCKED_CONNECT_SECONDS = 133;

const { wf, problems } = parseWorkflow(FILE, readFileSync(join(__dirname, '../.github/workflows', FILE), 'utf8'));
const job = wf.jobs?.[JOB] ?? {};
const steps: Step[] = job.steps ?? [];
const uploadIndex = steps.findIndex((s) => usesOf(s) === UPLOAD_ACTION);
const upload = steps[uploadIndex];
const testStep = steps.find((s) => String(s.run ?? '').includes(TEST_SCRIPT));
// Every later step that touches the coverage report, by name, inputs or
// command, so a renamed step is still selected.
const followUps = steps.slice(uploadIndex + 1).filter((s) => /coverage/i.test(JSON.stringify(s)));

const EVENTS = [
  { event_name: 'pull_request', ref: 'refs/pull/1/merge' },
  { event_name: 'push', ref: 'refs/heads/main' },
];
const OK: JobStatus = { failed: false, cancelled: false };

/** Whether `step` runs for `event` given each step's outcome and the job status. */
function runs(step: Step, event: (typeof EVENTS)[number], outcomes: Record<string, string>, status: JobStatus): boolean {
  const flat = Object.fromEntries(Object.entries(outcomes).map(([id, outcome]) => [`steps.${id}.outcome`, outcome]));
  const context = { ...stepsContext(flat), github: event, env: {} };
  return jobRuns(step.if, context, { missing: '', status });
}

describe(`${FILE} ${JOB}: Codecov upload (#1535)`, () => {
  test('the workflow parses and the job has the steps these tests read', () => {
    expect(problems).toEqual([]);
    expect(upload).toBeDefined();
    expect(typeof upload.id).toBe('string');
    expect(typeof testStep?.id).toBe('string');
    expect(followUps.length).toBeGreaterThan(0);
  });

  test('the host table below was read from the pinned action', () => {
    expect(upload.uses).toBe(READ_FROM);
  });

  test.each(UPLOAD_HOSTS)('$host: on the allowlist is $isListed ($reason)', ({ host, isListed }) => {
    expect(allowedEndpoints(job).includes(host)).toBe(isListed);
  });

  test('the upload step times out before one blocked host has used up its retries', () => {
    const minutes = upload['timeout-minutes'];
    expect(typeof minutes).toBe('number');
    expect(minutes).toBeGreaterThan(0);
    expect(Number(minutes) * 60).toBeLessThan(CURL_ATTEMPTS * BLOCKED_CONNECT_SECONDS);
    expect(Number(minutes)).toBeLessThan(Number(job['timeout-minutes']));
  });
});

describe(`${FILE} ${JOB}: steps that need only the local coverage report (#1535)`, () => {
  const ids = (): { tests: string; upload: string } => ({ tests: String(testStep?.id), upload: String(upload.id) });

  test.each(followUps.map((s) => [s.name ?? '', s] as const))('%s', (_name, step) => {
    const { tests, upload: up } = ids();
    const applies = EVENTS.filter((e) => runs(step, e, { [tests]: 'success', [up]: 'success' }, OK));
    expect(applies.length).toBeGreaterThan(0);
    for (const event of applies) {
      // A failed or timed-out upload fails the job; these steps still run.
      expect(runs(step, event, { [tests]: 'success', [up]: 'failure' }, { failed: true, cancelled: false })).toBe(true);
      // Failed tests leave no report worth publishing, and the upload is skipped.
      expect(runs(step, event, { [tests]: 'failure', [up]: 'skipped' }, { failed: true, cancelled: false })).toBe(false);
      // A cancelled job (including one cancelled mid-upload) runs none of them.
      expect(runs(step, event, { [tests]: 'success', [up]: 'cancelled' }, { failed: false, cancelled: true })).toBe(false);
    }
  });
});
