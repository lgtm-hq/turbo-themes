import { basename, join, normalize, relative } from 'node:path';
import { describe, expect, test } from 'vitest';
import vitestConfig from '../vitest.config';
import { parseAction, parseWorkflow } from './helpers/ci-cache-safety/parse';
import { loadRepo } from './helpers/ci-cache-safety/repo';
import { allowedEndpoints, usesOf } from './helpers/ci-cache-safety/steps';
import type { Job, Step } from './helpers/ci-cache-safety/types';
import { type JobStatus, jobRuns, jobStatus } from './helpers/gha-expression';
import { stepsContext } from './helpers/release-workflow';

// Issue #1535 removed Codecov; issue #1546 moved the coverage summary, PR
// comment and badge to lgtm-ci's reusable-coverage.yml. The reusable itself
// is tested in lgtm-ci; these tests pin this repository's side: Codecov stays
// out, the reporting job hands over the coverage the reusable reads, the
// coverage job runs exactly when that hand-off happened, and the Pages
// manifest names an artifact the workflow uploads.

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
        const passed = String(job.with?.['allowed-endpoints'] ?? '');
        const hosts = [...allowedEndpoints(job), ...passed.split(/\s+/).filter(Boolean)];
        return hosts.filter((h) => CODECOV_HOST.test(h)).map((h) => `${file}#${id}: ${h}`);
      }),
    );
    expect(offenders).toEqual([]);
  });
});

// lgtm-ci's contract at the pinned version (.github/workflows/reusable-coverage.yml):
// it downloads every artifact matching *-coverage into coverage-artifacts/.
const REUSABLE = 'lgtm-hq/lgtm-ci/.github/workflows/reusable-coverage.yml';
const DOWNLOAD_SUFFIX = '-coverage';
const DOWNLOAD_DIR = 'coverage-artifacts';
const UPLOAD_ARTIFACT = 'actions/upload-artifact';

const FILE = 'quality-ci-main.yml';

/** `value`, or an error naming what the workflow lacks, so a missing piece fails loudly instead of reading as empty. */
function required<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`${FILE}: ${what}`);
  return value;
}

const workflow = required(parsed.find((w) => w.file === FILE)?.wf, 'the workflow is missing');
const jobs: Record<string, Job> = workflow.jobs ?? {};
const [coverageId, coverage] = required(
  Object.entries(jobs).find(([, job]) => (job.uses ?? '').startsWith(`${REUSABLE}@`)),
  `no job calls ${REUSABLE}`,
);
const reportingId = required(coverage.needs?.[0], `${coverageId} needs no job`);
const reporting = required(jobs[reportingId], `${coverageId} needs a job that does not exist`);
const reportingSteps = reporting.steps ?? [];

/** The `needs.<job>.outputs.<name>` the coverage job's condition reads. */
const handoffOutput = required(/needs\.([\w-]+)\.outputs\.([\w-]+)/.exec(coverage.if ?? ''), `${coverageId} reads no job output`);
const handoffOutputName = handoffOutput[2];
/** The step whose artifact id that output carries. */
const handoffStepId = required(
  /steps\.([\w-]+)\.outputs\.artifact-id/.exec(reporting.outputs?.[handoffOutputName] ?? '')?.[1],
  `${reportingId}.outputs.${handoffOutputName} carries no artifact id`,
);
const upload = required(
  reportingSteps.find((s) => s.id === handoffStepId),
  `${reportingId} has no step ${handoffStepId}`,
);
const pipelineId = required(/\bsteps\.([\w-]+)\.outcome\b/.exec(upload.if ?? '')?.[1], 'the hand-off reads no step outcome');

const bundle = required(
  repo.manifest?.bundles.find((b) => b.workflow === workflow.name),
  'no Pages bundle names this workflow',
);
const pagesUpload = required(
  reportingSteps.find((s) => usesOf(s) === UPLOAD_ARTIFACT && s.with?.name === bundle.artifact),
  `${reportingId} does not upload ${bundle.artifact}`,
);

describe(`${FILE}: hand-off from ${reportingId} to lgtm-ci (#1546)`, () => {
  test('a job calls lgtm-ci reusable-coverage.yml and needs only the job that runs the tests', () => {
    expect(coverage.needs).toEqual([reportingId]);
    expect(reportingSteps.some((s) => s.id === pipelineId)).toBe(true);
    expect(reportingSteps.some((s) => String(s.run ?? '').includes('./scripts/local/build.sh'))).toBe(true);
  });

  test('uses the same lgtm-ci pin as the rest of the workflow', () => {
    const pins = new Set(
      Object.values(jobs)
        .map((job) => job.uses ?? '')
        .filter((uses) => uses.startsWith('lgtm-hq/lgtm-ci/'))
        .map((uses) => uses.split('@')[1]),
    );
    expect(pins.size).toBe(1);
    expect([...pins][0]).toMatch(/^[0-9a-f]{40}$/);
  });

  test('the condition reads an output that carries the upload step artifact id', () => {
    expect(handoffOutput[1]).toBe(reportingId);
    expect(usesOf(upload)).toBe(UPLOAD_ARTIFACT);
  });

  test('uploads one Vitest LCOV report under a name the reusable downloads', () => {
    const reports = vitestConfig.test?.coverage;
    const reporter = reports?.reporter;
    // A reporter is a name or a [name, options] pair.
    const names = (Array.isArray(reporter) ? reporter : [reporter]).map((r) => (Array.isArray(r) ? r[0] : r));
    expect(names).toContain('lcov');
    const lcov = normalize(join(String(reports?.reportsDirectory), 'lcov.info'));
    expect(normalize(String(upload.with?.path))).toBe(lcov);
    expect(String(upload.with?.name).endsWith(DOWNLOAD_SUFFIX)).toBe(true);
    // A missing report fails the step instead of skipping the hand-off silently.
    expect(upload.with?.['if-no-files-found']).toBe('error');
  });

  test('points the reusable at that file, read as LCOV', () => {
    expect(coverage.with?.['coverage-files']).toBe(`${DOWNLOAD_DIR}/${basename(String(upload.with?.path))}`);
    expect(coverage.with?.format).toBe('lcov');
  });

  test('no other artifact of the workflow matches the download pattern, so nothing else is merged in', () => {
    const names = Object.values(jobs)
      .flatMap((job) => job.steps ?? [])
      .filter((s) => usesOf(s) === UPLOAD_ARTIFACT)
      .map((s) => String(s.with?.name));
    expect(names.filter((n) => n.endsWith(DOWNLOAD_SUFFIX))).toEqual([upload.with?.name]);
  });

  test('keeps Vitest as the only coverage gate', () => {
    // The gate in effect before #1546, unchanged.
    expect(vitestConfig.test?.coverage?.thresholds).toEqual({ lines: 85, functions: 85, branches: 85, statements: 85 });
    // The reusable takes one threshold; left unset (0) it checks nothing.
    expect(coverage.with?.threshold).toBeUndefined();
  });

  test('holds only the permissions it needs, with egress blocked', () => {
    expect(coverage.permissions).toEqual({ contents: 'read', 'pull-requests': 'write' });
    expect(reporting.permissions).toEqual({ contents: 'read' });
    expect(coverage.with?.['egress-policy']).toBe('block');
  });

  test('the PR comment is lgtm-ci’s alone: no local step posts a coverage comment', () => {
    const posters = Object.values(jobs)
      .flatMap((job) => job.steps ?? [])
      .filter((s) => /coverage/i.test(String(s.with?.marker ?? '')) || /coverage/i.test(String(s.with?.['comment-file'] ?? '')));
    expect(posters).toEqual([]);
    expect(coverage.with?.['comment-marker']).toBeUndefined();
  });
});

describe(`.github/pages-bundle-manifest.json: the ${FILE} coverage bundle (#1546)`, () => {
  test('names an artifact the workflow really uploads, from its report', () => {
    // relative('', p) resolves both against one root, so `coverage/` and `./coverage` compare equal.
    expect(relative('', String(pagesUpload.with?.path))).toBe(relative('', String(vitestConfig.test?.coverage?.reportsDirectory)));
  });

  test('takes only a successful run', () => {
    expect(bundle).toMatchObject({ require_success: true });
  });
});

/** Where a cancellation lands in the reporting job: not at all, or just before or just after the hand-off upload. */
type Cancellation = 'none' | 'before-handoff' | 'after-handoff';

/** One run of the workflow, as the conditions see it. */
interface Scenario {
  name: string;
  github: { event_name: string; ref: string };
  /** Outcome of the step that runs the tests. */
  tests: 'success' | 'failure';
  /** A later step of the reporting job failed. */
  laterFailure: boolean;
  cancelled: Cancellation;
  act: boolean;
  /** Expected: the coverage hand-off is uploaded, the Pages HTML is uploaded, the lgtm-ci job runs. */
  expected: { handoff: boolean; pagesHtml: boolean; coverageJob: boolean };
}

const PR = { event_name: 'pull_request', ref: 'refs/pull/1/merge' };
const MAIN = { event_name: 'push', ref: 'refs/heads/main' };
const QUEUE = { event_name: 'merge_group', ref: 'refs/heads/gh-readonly-queue/main/pr-1' };
const base = { tests: 'success', laterFailure: false, cancelled: 'none', act: false } as const;
const NOTHING = { handoff: false, pagesHtml: false, coverageJob: false };

const SCENARIOS: Scenario[] = [
  { name: 'pull request', github: PR, ...base, expected: { handoff: true, pagesHtml: false, coverageJob: true } },
  { name: 'push to main', github: MAIN, ...base, expected: { handoff: true, pagesHtml: true, coverageJob: true } },
  { name: 'merge queue', github: QUEUE, ...base, expected: { handoff: true, pagesHtml: false, coverageJob: true } },
  { name: 'pull request, failed tests', github: PR, ...base, tests: 'failure', expected: NOTHING },
  { name: 'push to main, failed tests', github: MAIN, ...base, tests: 'failure', expected: NOTHING },
  {
    name: 'pull request, a later check failed',
    github: PR,
    ...base,
    laterFailure: true,
    expected: { handoff: true, pagesHtml: false, coverageJob: true },
  },
  {
    name: 'push to main, a later check failed',
    github: MAIN,
    ...base,
    laterFailure: true,
    expected: { handoff: true, pagesHtml: true, coverageJob: true },
  },
  { name: 'pull request, cancelled before the hand-off', github: PR, ...base, cancelled: 'before-handoff', expected: NOTHING },
  { name: 'push to main, cancelled before the hand-off', github: MAIN, ...base, cancelled: 'before-handoff', expected: NOTHING },
  {
    name: 'pull request, cancelled after the hand-off was uploaded',
    github: PR,
    ...base,
    cancelled: 'after-handoff',
    expected: { handoff: true, pagesHtml: false, coverageJob: false },
  },
  {
    name: 'push to main, cancelled after the hand-off was uploaded',
    github: MAIN,
    ...base,
    cancelled: 'after-handoff',
    expected: { handoff: true, pagesHtml: false, coverageJob: false },
  },
  { name: 'pull request under act', github: PR, ...base, act: true, expected: NOTHING },
  { name: 'push to main under act', github: MAIN, ...base, act: true, expected: NOTHING },
];

const scenario = (name: string): Scenario =>
  required(
    SCENARIOS.find((s) => s.name === name),
    `no scenario named ${name}`,
  );

/** Missing step and job outputs are '' in Actions, not null. */
const OPTS = { missing: '' };
/** A stand-in for the id upload-artifact reports. */
const ARTIFACT_ID = '4242';
const handoffIndex = reportingSteps.indexOf(upload);

/** Whether a step at position `at` of the reporting job sees the run as cancelled. */
function cancelledAt(s: Scenario, at: number): boolean {
  if (s.cancelled === 'none') return false;
  return at >= (s.cancelled === 'before-handoff' ? handoffIndex : handoffIndex + 1);
}

/** Whether `step`, at position `at` of the reporting job, runs in `s`. */
function stepRuns(step: Step, s: Scenario, at = reportingSteps.indexOf(step)): boolean {
  const context = {
    ...stepsContext({ [`steps.${pipelineId}.outcome`]: s.tests }),
    github: s.github,
    env: s.act ? { ACT: 'true' } : {},
  };
  const status: JobStatus = { failed: s.tests === 'failure' || s.laterFailure, cancelled: cancelledAt(s, at) };
  return jobRuns(step.if, context, { ...OPTS, status });
}

/** The coverage job's condition after the reporting job ran `s`, with the given condition text. */
function coverageJobRuns(condition: string | undefined, s: Scenario): boolean {
  const failed = s.tests === 'failure' || s.laterFailure;
  const result = s.cancelled !== 'none' ? 'cancelled' : failed ? 'failure' : 'success';
  const outputs = stepRuns(upload, s) ? { [handoffOutputName]: ARTIFACT_ID } : {};
  const needs = { [reportingId]: { result, outputs } };
  return jobRuns(condition, { github: s.github, needs }, { ...OPTS, status: jobStatus(needs, s.cancelled !== 'none') });
}

describe(`${FILE}: when coverage is handed over and reported (#1546)`, () => {
  test.each(SCENARIOS)('$name', (s) => {
    expect({
      handoff: stepRuns(upload, s),
      pagesHtml: stepRuns(pagesUpload, s),
      coverageJob: coverageJobRuns(coverage.if, s),
    }).toEqual(s.expected);
  });

  test('mutation: without !cancelled() the coverage job would skip after a later check failed', () => {
    const s = scenario('pull request, a later check failed');
    const withoutStatus = String(coverage.if).replace(/!cancelled\(\)\s*&&\s*/, '');
    expect(withoutStatus).not.toBe(coverage.if);
    expect(coverageJobRuns(coverage.if, s)).toBe(true);
    expect(coverageJobRuns(withoutStatus, s)).toBe(false);
  });

  test('mutation: with always() for !cancelled() the coverage job would run in a cancelled run', () => {
    const s = scenario('pull request, cancelled after the hand-off was uploaded');
    const always = String(coverage.if).replace('!cancelled()', 'always()');
    expect(always).not.toBe(coverage.if);
    expect(coverageJobRuns(coverage.if, s)).toBe(false);
    expect(coverageJobRuns(always, s)).toBe(true);
  });

  test('mutation: without the act guard the hand-off would run under act', () => {
    const s = scenario('pull request under act');
    const unguarded = { ...upload, if: String(upload.if).replace(/\s*&&\s*!env\.ACT/, '') };
    expect(unguarded.if).not.toBe(upload.if);
    expect(stepRuns(unguarded, s, handoffIndex)).toBe(true);
  });
});
