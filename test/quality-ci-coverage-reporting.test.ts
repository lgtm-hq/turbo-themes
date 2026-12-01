import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { parseAction, parseWorkflow } from './helpers/ci-cache-safety/parse';
import { loadRepo } from './helpers/ci-cache-safety/repo';
import { allowedEndpoints, usesOf } from './helpers/ci-cache-safety/steps';
import type { Step } from './helpers/ci-cache-safety/types';
import { type JobStatus, jobRuns } from './helpers/gha-expression';
import { stepsContext } from './helpers/release-workflow';

// Issue #1535: the Codecov upload delivered nothing and could stall the
// "Coverage & Reporting" job until its time limit, so Codecov was removed.
// Coverage is reported from the local report only. These tests keep Codecov
// out, and check that the steps using the local report run exactly when
// that report exists.

const repo = loadRepo(join(__dirname, '..'));
const parsed = Object.entries(repo.workflows).map(([file, text]) => ({ file, ...parseWorkflow(file, text) }));
const actions = Object.entries(repo.actions).map(([path, text]) => ({ path, ...parseAction(path, text) }));

/** A Codecov host name, with or without a port. */
const CODECOV_HOST = /(^|\.)codecov\.io(:\d+)?$/i;
/** Codecov's own actions are published under the `codecov` owner. */
const isCodecovAction = (step: Step): boolean => usesOf(step).startsWith('codecov/');

describe('Codecov is not used (#1535)', () => {
  test('every workflow and local action parses', () => {
    expect(parsed.flatMap((w) => w.problems)).toEqual([]);
    expect(actions.flatMap((a) => a.problems)).toEqual([]);
  });

  test('no workflow or local action step uses a Codecov action', () => {
    const offenders = [
      ...parsed.flatMap(({ file, wf }) =>
        Object.entries(wf.jobs ?? {}).flatMap(([id, job]) =>
          (job.steps ?? []).filter(isCodecovAction).map((s) => `${file}#${id}: ${s.uses}`),
        ),
      ),
      ...actions.flatMap(({ path, action }) =>
        (action?.runs?.steps ?? []).filter(isCodecovAction).map((s) => `${path}: ${s.uses}`),
      ),
    ];
    expect(offenders).toEqual([]);
  });

  test('no job allowlist names a Codecov host', () => {
    const offenders = parsed.flatMap(({ file, wf }) =>
      Object.entries(wf.jobs ?? {}).flatMap(([id, job]) => {
        // A reusable-workflow caller passes its allowlist as an input.
        const passed = String((job as { with?: Record<string, unknown> }).with?.['allowed-endpoints'] ?? '');
        const hosts = [...allowedEndpoints(job), ...passed.split(/\s+/).filter(Boolean)];
        return hosts.filter((h) => CODECOV_HOST.test(h)).map((h) => `${file}#${id}: ${h}`);
      }),
    );
    expect(offenders).toEqual([]);
  });
});

const FILE = 'quality-ci-main.yml';
const JOB = 'reporting';
const TEST_SCRIPT = './scripts/local/build.sh';

const steps: Step[] = parsed.find((w) => w.file === FILE)?.wf.jobs?.[JOB]?.steps ?? [];
const pipelineIndex = steps.findIndex((s) => String(s.run ?? '').includes(TEST_SCRIPT));
const pipeline = steps[pipelineIndex];
// Every later step that touches the coverage report, by name, inputs or
// command, so a renamed step is still selected.
const reporting = steps.slice(pipelineIndex + 1).filter((s) => /coverage/i.test(JSON.stringify(s)));

const EVENTS = [
  { event_name: 'pull_request', ref: 'refs/pull/1/merge' },
  { event_name: 'push', ref: 'refs/heads/main' },
];

/** Whether `step` runs for `event` when the pipeline step ended with `outcome` and the job is in `status`. */
function runs(step: Step, event: (typeof EVENTS)[number], outcome: string, status: JobStatus): boolean {
  const context = { ...stepsContext({ [`steps.${String(pipeline.id)}.outcome`]: outcome }), github: event, env: {} };
  return jobRuns(step.if, context, { missing: '', status });
}

describe(`${FILE} ${JOB}: steps that use the local coverage report (#1535)`, () => {
  test('the pipeline step has an id and is followed by coverage steps', () => {
    expect(typeof pipeline?.id).toBe('string');
    expect(reporting.length).toBeGreaterThan(0);
  });

  test.each(reporting.map((s) => [s.name ?? '', s] as const))('%s', (_name, step) => {
    const applies = EVENTS.filter((e) => runs(step, e, 'success', { failed: false, cancelled: false }));
    expect(applies.length).toBeGreaterThan(0);
    for (const event of applies) {
      // A later check failed, but the report exists: still run.
      expect(runs(step, event, 'success', { failed: true, cancelled: false })).toBe(true);
      // Failed tests leave no report worth publishing.
      expect(runs(step, event, 'failure', { failed: true, cancelled: false })).toBe(false);
      // A cancelled run publishes nothing.
      expect(runs(step, event, 'success', { failed: false, cancelled: true })).toBe(false);
    }
  });
});
