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
const workflow = parsed.find((w) => w.file === FILE)?.wf ?? {};
const jobs: Record<string, Job> = workflow.jobs ?? {};
const coverageEntry = Object.entries(jobs).find(([, job]) => (job.uses ?? '').startsWith(`${REUSABLE}@`));
const [coverageId, coverage] = coverageEntry ?? ['', {} as Job];
const [reportingId] = coverage.needs ?? [];
const reporting: Job = jobs[reportingId] ?? {};
const reportingSteps = reporting.steps ?? [];

/** The `needs.<job>.outputs.<name>` the coverage job's condition reads. */
const handoffOutput = /needs\.([\w-]+)\.outputs\.([\w-]+)/.exec(coverage.if ?? '');
/** The step whose artifact id that output carries. */
const handoffStepId = /steps\.([\w-]+)\.outputs\.artifact-id/.exec(reporting.outputs?.[handoffOutput?.[2] ?? ''] ?? '')?.[1];
const upload = reportingSteps.find((s) => s.id === handoffStepId);
const pipeline = reportingSteps.find((s) => /\bsteps\.([\w-]+)\.outcome\b/.exec(upload?.if ?? '')?.[1] === s.id);

const bundle = repo.manifest?.bundles.find((b) => b.workflow === workflow.name);
const pagesUpload = reportingSteps.find((s) => usesOf(s) === UPLOAD_ARTIFACT && s.with?.name === bundle?.artifact);

describe(`${FILE}: hand-off from ${reportingId} to lgtm-ci (#1546)`, () => {
  test('a job calls lgtm-ci reusable-coverage.yml and needs only the job that runs the tests', () => {
    expect(coverageId).not.toBe('');
    expect(coverage.needs).toEqual([reportingId]);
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
    expect(handoffOutput?.[1]).toBe(reportingId);
    expect(upload).toBeDefined();
    expect(usesOf(upload as Step)).toBe(UPLOAD_ARTIFACT);
  });

  test('uploads one Vitest LCOV report under a name the reusable downloads', () => {
    const reports = vitestConfig.test?.coverage;
    const reporters = (reports?.reporter ?? []) as string[];
    expect(reporters).toContain('lcov');
    const lcov = normalize(join(String(reports?.reportsDirectory), 'lcov.info'));
    expect(normalize(String(upload?.with?.path))).toBe(lcov);
    expect(String(upload?.with?.name).endsWith(DOWNLOAD_SUFFIX)).toBe(true);
    // A missing report fails the step instead of skipping the hand-off silently.
    expect(upload?.with?.['if-no-files-found']).toBe('error');
  });

  test('points the reusable at that file, read as LCOV', () => {
    expect(coverage.with?.['coverage-files']).toBe(`${DOWNLOAD_DIR}/${basename(String(upload?.with?.path))}`);
    expect(coverage.with?.format).toBe('lcov');
  });

  test('no other artifact of the workflow matches the download pattern, so nothing else is merged in', () => {
    const names = Object.values(jobs)
      .flatMap((job) => job.steps ?? [])
      .filter((s) => usesOf(s) === UPLOAD_ARTIFACT)
      .map((s) => String(s.with?.name));
    expect(names.filter((n) => n.endsWith(DOWNLOAD_SUFFIX))).toEqual([upload?.with?.name]);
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
    expect(bundle).toBeDefined();
    expect(pagesUpload).toBeDefined();
    // relative('', p) resolves both against one root, so `coverage/` and `./coverage` compare equal.
    expect(relative('', String(pagesUpload?.with?.path))).toBe(relative('', String(vitestConfig.test?.coverage?.reportsDirectory)));
  });

  test('takes only a successful run', () => {
    expect(bundle).toMatchObject({ require_success: true });
  });
});

/** One run of the workflow, as the conditions see it. */
interface Scenario {
  name: string;
  github: { event_name: string; ref: string };
  /** Outcome of the step that runs the tests. */
  tests: 'success' | 'failure';
  /** A later step of the reporting job failed. */
  laterFailure: boolean;
  cancelled: boolean;
  act: boolean;
  /** Expected: the coverage hand-off is uploaded, the Pages HTML is uploaded, the lgtm-ci job runs. */
  expected: { handoff: boolean; pagesHtml: boolean; coverageJob: boolean };
}

const PR = { event_name: 'pull_request', ref: 'refs/pull/1/merge' };
const MAIN = { event_name: 'push', ref: 'refs/heads/main' };
const QUEUE = { event_name: 'merge_group', ref: 'refs/heads/gh-readonly-queue/main/pr-1' };
const base = { tests: 'success', laterFailure: false, cancelled: false, act: false } as const;

const SCENARIOS: Scenario[] = [
  { name: 'pull request', github: PR, ...base, expected: { handoff: true, pagesHtml: false, coverageJob: true } },
  { name: 'push to main', github: MAIN, ...base, expected: { handoff: true, pagesHtml: true, coverageJob: true } },
  { name: 'merge queue', github: QUEUE, ...base, expected: { handoff: true, pagesHtml: false, coverageJob: true } },
  {
    name: 'pull request, failed tests',
    github: PR,
    ...base,
    tests: 'failure',
    expected: { handoff: false, pagesHtml: false, coverageJob: false },
  },
  {
    name: 'push to main, failed tests',
    github: MAIN,
    ...base,
    tests: 'failure',
    expected: { handoff: false, pagesHtml: false, coverageJob: false },
  },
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
  {
    name: 'pull request, cancelled run',
    github: PR,
    ...base,
    cancelled: true,
    expected: { handoff: false, pagesHtml: false, coverageJob: false },
  },
  {
    name: 'push to main, cancelled run',
    github: MAIN,
    ...base,
    cancelled: true,
    expected: { handoff: false, pagesHtml: false, coverageJob: false },
  },
  { name: 'pull request under act', github: PR, ...base, act: true, expected: { handoff: false, pagesHtml: false, coverageJob: false } },
  { name: 'push to main under act', github: MAIN, ...base, act: true, expected: { handoff: false, pagesHtml: false, coverageJob: false } },
];

/** Missing step and job outputs are '' in Actions, not null. */
const OPTS = { missing: '' };
/** A stand-in for the id upload-artifact reports. */
const ARTIFACT_ID = '4242';

function stepRuns(step: Step | undefined, s: Scenario): boolean {
  const context = {
    ...stepsContext({ [`steps.${String(pipeline?.id)}.outcome`]: s.tests }),
    github: s.github,
    env: s.act ? { ACT: 'true' } : {},
  };
  const status: JobStatus = { failed: s.tests === 'failure' || s.laterFailure, cancelled: s.cancelled };
  return jobRuns(step?.if, context, { ...OPTS, status });
}

/** The coverage job's condition after the reporting job ran `s`, with the given condition text. */
function coverageJobRuns(condition: string | undefined, s: Scenario): boolean {
  const failed = s.tests === 'failure' || s.laterFailure;
  const outputs = stepRuns(upload, s) ? { [String(handoffOutput?.[2])]: ARTIFACT_ID } : {};
  const needs = { [reportingId]: { result: failed ? 'failure' : 'success', outputs } };
  return jobRuns(condition, { github: s.github, needs }, { ...OPTS, status: jobStatus(needs, s.cancelled) });
}

describe(`${FILE}: when coverage is handed over and reported (#1546)`, () => {
  test('the scenarios reach the steps and job under test', () => {
    expect(pipeline?.id).toEqual(expect.any(String));
    expect(upload).toBeDefined();
    expect(pagesUpload).toBeDefined();
  });

  test.each(SCENARIOS)('$name', (s) => {
    expect({
      handoff: stepRuns(upload, s),
      pagesHtml: stepRuns(pagesUpload, s),
      coverageJob: coverageJobRuns(coverage.if, s),
    }).toEqual(s.expected);
  });

  test('mutation: without !cancelled() the coverage job would skip after a later check failed', () => {
    const scenario = SCENARIOS.find((s) => s.laterFailure && s.github === PR) as Scenario;
    const withoutStatus = String(coverage.if).replace(/!cancelled\(\)\s*&&\s*/, '');
    expect(withoutStatus).not.toBe(coverage.if);
    expect(coverageJobRuns(coverage.if, scenario)).toBe(true);
    expect(coverageJobRuns(withoutStatus, scenario)).toBe(false);
  });

  test('mutation: without the act guard the hand-off would run under act', () => {
    const scenario = SCENARIOS.find((s) => s.act && s.github === PR) as Scenario;
    const unguarded = { ...upload, if: String(upload?.if).replace(/\s*&&\s*!env\.ACT/, '') };
    expect(unguarded.if).not.toBe(upload?.if);
    expect(stepRuns(unguarded, scenario)).toBe(true);
  });
});
