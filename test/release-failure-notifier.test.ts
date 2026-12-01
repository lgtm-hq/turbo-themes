import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { jobRuns, jobStatus, render } from './helpers/gha-expression';
import {
  DOCS,
  LANES,
  Notifier,
  WORKFLOWS,
  channelResults,
  laneKey,
  lgtmCiPins,
  loadLane,
  needsWith,
} from './helpers/release-notifier';

// Issue #1344: every release lane reports a failed or cancelled run through
// one of lgtm-ci's failure notifiers. The notifiers (filing, deduplication,
// closing, issue body) are lgtm-ci's and are tested there; these tests pin
// the caller wiring: when the job runs, what it is given, and what it may
// do. That an issue is filed, updated and closed can only be proven by a
// real run (see docs/RELEASE-TRAIN.md, "Release failure issues").

// Missing step and job outputs are '' in Actions, not null.
const OPTS = { missing: '' };
const TAG = 'v9.8.7';
const REPO = 'lgtm-hq/turbo-themes';
const FORK = 'someone/turbo-themes';
const tagPush = { repository: REPO, event_name: 'push', ref: `refs/tags/${TAG}`, ref_type: 'tag', ref_name: TAG };
const mainPush = { repository: REPO, event_name: 'push', ref: 'refs/heads/main', ref_type: 'branch', ref_name: 'main' };
const branchDispatch = { ...mainPush, event_name: 'workflow_dispatch' };
const otherBranch = { ...branchDispatch, ref: 'refs/heads/fix', ref_name: 'fix' };

/** Whether a job's `if:` passes, with GitHub's implicit success() gate from the results in `needs`. */
const passes = (condition: string | undefined, github: Record<string, unknown>, needs: Record<string, unknown>) =>
  jobRuns(condition, { github, needs }, { ...OPTS, status: jobStatus(needs) });
/** The same condition with its status function removed, as a careless edit would leave it. */
const withoutAlways = (condition: string | undefined): string => {
  const stripped = String(condition).replace(/always\(\)\s*&&\s*/, '');
  if (stripped === condition) throw new Error('the condition has no always() to remove');
  return stripped;
};
const ACTIONABLE = ['failure', 'cancelled'];
const QUIET = ['success', 'skipped'];
const PERMISSIONS = { actions: 'read', contents: 'read', issues: 'write' };

const [PIN] = [...lgtmCiPins()];

describe('release lanes: one lgtm-ci pin', () => {
  test('every lgtm-ci caller, notifiers included, uses one pin with an exact version comment', () => {
    expect(lgtmCiPins().size).toBe(1);
  });
});

describe.each(LANES)('$file: failure notifier (issue #1344)', ({ file, notifier: expected }) => {
  const lane = loadLane(file);
  const { notifier, producers, jobs } = lane;
  const runs = (github: Record<string, unknown>, needs: Record<string, unknown>): boolean =>
    passes(notifier.if, github, needs);
  const actionableGithub = expected === Notifier.Tag ? tagPush : mainPush;

  test.each(ACTIONABLE)('does not run in a fork, even when a job is %s', (result) => {
    const needs = needsWith(producers, 'success', { [producers[0]]: { result } });
    expect(runs(actionableGithub, needs)).toBe(true);
    expect(runs({ ...actionableGithub, repository: FORK }, needs)).toBe(false);
  });

  test.each(producers.flatMap((id) => ACTIONABLE.map((result) => [id, result])))(
    'mutation: without always() the condition would skip the notifier when %s is %s',
    (id, result) => {
      const needs = needsWith(producers, 'success', { [id]: { result } });
      expect(runs(actionableGithub, needs)).toBe(true);
      expect(passes(withoutAlways(notifier.if), actionableGithub, needs)).toBe(false);
    },
  );

  test('calls the expected lgtm-ci notifier at the repository pin', () => {
    const [sha] = PIN.split(' # ');
    expect(notifier.uses).toBe(`${expected.reusable}@${sha}`);
    expect(lane.raw).toContain(`${expected.reusable}@${PIN}`);
    expect(notifier.with?.['workflow-key']).toBe(laneKey(file));
    expect(notifier.with?.['egress-policy']).toBe('block');
  });

  test('needs every other job, and nothing needs it', () => {
    expect([...(notifier.needs ?? [])].sort()).toEqual([...producers].sort());
    for (const id of producers) expect(jobs[id].needs ?? [], id).not.toContain(lane.notifierId);
  });

  test('cannot mask a producer: no continue-on-error, no steps, no secrets', () => {
    expect(notifier['continue-on-error']).toBeUndefined();
    expect(notifier.steps).toEqual([]);
    expect(notifier.secrets).toBeUndefined();
  });

  test('holds exactly the permissions the notifier needs, and is the only job with issues: write', () => {
    expect(notifier.permissions).toEqual(PERMISSIONS);
    expect(lane.workflowPermissions).toEqual({ contents: 'read' });
    const issueWriters = Object.entries(jobs)
      .filter(([, job]) => (job.permissions as Record<string, string> | undefined)?.issues === 'write')
      .map(([id]) => id);
    expect(issueWriters).toEqual([lane.notifierId]);
  });

  test('is listed with its tracking key in docs/RELEASE-TRAIN.md', () => {
    const doc = readFileSync(join(DOCS, 'RELEASE-TRAIN.md'), 'utf8');
    const target = expected === Notifier.Tag ? '<tag>' : 'main';
    expect(doc).toContain(`${expected.prefix}:${laneKey(file)}:${target}`);
  });

  if (expected === Notifier.Tag) {
    const github = tagPush;

    test.each(producers.flatMap((id) => ACTIONABLE.map((result) => [id, result])))(
      'on a tag, runs and passes %s = %s to the notifier',
      (id, result) => {
        const needs = needsWith(producers, 'success', { [id]: { result } });
        expect(runs(github, needs)).toBe(true);
        const channels = channelResults(render(String(notifier.with?.channels), { github, needs }, OPTS));
        expect(Object.keys(channels).sort()).toEqual([...producers].sort());
        expect(channels[id]).toBe(result);
      },
    );

    test.each(QUIET)('on a tag where every job is %s, passes only that result (the notifier just closes)', (r) => {
      const needs = needsWith(producers, r);
      expect(runs(github, needs)).toBe(true);
      const channels = channelResults(render(String(notifier.with?.channels), { github, needs }, OPTS));
      expect(new Set(Object.values(channels))).toEqual(new Set([r]));
    });

    test('keys the issue on the pushed tag', () => {
      const needs = needsWith(producers, 'failure');
      expect(render(String(notifier.with?.tag), { github, needs }, OPTS)).toBe(TAG);
    });

    test.each([...ACTIONABLE, ...QUIET])('does not run on a branch, whatever the result (%s)', (result) => {
      expect(runs(branchDispatch, needsWith(producers, result))).toBe(false);
    });
  } else {
    test.each(producers.flatMap((id) => ACTIONABLE.map((result) => [id, result])))(
      'on main, runs when %s is %s',
      (id, result) => {
        expect(runs(mainPush, needsWith(producers, 'success', { [id]: { result } }))).toBe(true);
        expect(runs(branchDispatch, needsWith(producers, 'success', { [id]: { result } }))).toBe(true);
      },
    );

    test.each(QUIET)('does not run when every job is %s', (result) => {
      expect(runs(mainPush, needsWith(producers, result))).toBe(false);
    });

    test.each(ACTIONABLE)('does not run on another branch (%s)', (result) => {
      expect(runs(otherBranch, needsWith(producers, result))).toBe(false);
    });
  }
});

describe('release-publish-pr.yml: the notifier keys on the validated tag', () => {
  const { notifier, producers } = loadLane('release-publish-pr.yml');
  const tagInput = String(notifier.with?.tag);
  const resolveTag = producers.find((id) => tagInput.includes(`needs.${id}.outputs.tag`));
  if (resolveTag === undefined) throw new Error('the notifier tag does not come from a job output');
  const resolved = (result: string, tag: string): Record<string, unknown> =>
    needsWith(producers, 'skipped', { [resolveTag]: { result, outputs: tag ? { tag } : {} } });
  const ctx = (github: Record<string, unknown>, needs: Record<string, unknown>) => ({ github, needs });
  const runsFor = (github: Record<string, unknown>, needs: Record<string, unknown>) =>
    passes(notifier.if, github, needs);

  test('a manual run reports under the tag it resolved, not the branch it ran on', () => {
    const needs = resolved('success', TAG);
    expect(runsFor(branchDispatch, needs)).toBe(true);
    expect(render(String(notifier.with?.tag), ctx(branchDispatch, needs), OPTS)).toBe(TAG);
  });

  test('a manual run whose tag did not resolve is not reported', () => {
    expect(runsFor(branchDispatch, resolved('failure', ''))).toBe(false);
  });

  test('a tag push whose tag did not resolve is reported under the pushed tag', () => {
    const needs = resolved('failure', '');
    expect(runsFor(tagPush, needs)).toBe(true);
    expect(render(String(notifier.with?.tag), ctx(tagPush, needs), OPTS)).toBe(TAG);
  });
});

describe('publish-python.yml: the build/publish split (issue #1347) survives the notifier', () => {
  test('besides the notifier, the workflow has exactly a build and a publish job', () => {
    expect([...loadLane('publish-python.yml').producers].sort()).toEqual(['build', 'publish']);
  });
});

describe('release-version-pr.yml: the notifier can be dropped at the #1526 cutover', () => {
  test('it is a separate job that no step or job refers to', () => {
    const lane = loadLane('release-version-pr.yml');
    const mentions = lane.raw.split(`needs.${lane.notifierId}`).length - 1;
    expect(mentions).toBe(0);
    expect(readFileSync(join(WORKFLOWS, 'TRIGGERS.md'), 'utf8')).toContain('#1526');
  });
});
