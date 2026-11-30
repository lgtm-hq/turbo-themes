import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';
import { evaluate, jobRuns } from './helpers/gha-expression';

// Issue #1352: opened/labeled bursts on one PR must not cancel an admitted
// assignment run. With a per-PR concurrency group and cancel-in-progress, the
// `labeled` run that Renovate and the release bot trigger seconds after
// `opened` cancelled the `opened` run (e.g. runs 124176128870 / #1266 and
// 46396272765), leaving a cancelled check on the head that an all-checks gate
// (#1269) must treat as failed. These fixtures replay those event sequences
// through the workflow's real `on`, `concurrency` and job `if:` text.

const ROOT = join(__dirname, '..');
const WORKFLOW = '.github/workflows/pr-auto-assign.yml';

type Concurrency = string | { group: string; 'cancel-in-progress'?: boolean | string } | undefined;
type Workflow = {
  on: { pull_request_target: { types: string[] } };
  concurrency?: Concurrency;
  jobs: Record<string, { if?: string; uses?: string; concurrency?: Concurrency }>;
};

const workflow = load(readFileSync(join(ROOT, WORKFLOW), 'utf8')) as Workflow;
const [jobId, job] = Object.entries(workflow.jobs)[0];

type PullRequest = { number: number; labels: string[]; assignees: string[] };
type Event = { action: string; pr: PullRequest };

function context(event: Event, runId: number): Record<string, unknown> {
  return {
    github: {
      run_id: runId,
      workflow: 'PR - Auto Assign',
      event_name: 'pull_request_target',
      event: {
        action: event.action,
        pull_request: {
          number: event.pr.number,
          labels: event.pr.labels.map((name) => ({ name })),
          assignees: event.pr.assignees.map((login) => ({ login })),
          user: { login: 'renovate[bot]', type: 'Bot' },
        },
      },
    },
  };
}

function render(template: string, ctx: Record<string, unknown>): string {
  return template.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expr: string) => String(evaluate(expr, ctx)));
}

function settings(c: Concurrency, ctx: Record<string, unknown>): { group: string; cancel: boolean } | null {
  if (c === undefined) return null;
  if (typeof c === 'string') return { group: render(c, ctx), cancel: false };
  const cancel = c['cancel-in-progress'];
  return {
    group: render(c.group, ctx),
    cancel: typeof cancel === 'string' ? render(cancel, ctx) === 'true' : cancel === true,
  };
}

type Run = { event: Event; triggered: boolean; jobRuns: boolean; cancelled: boolean };

/**
 * Replays a burst of events that all arrive before any earlier run finishes,
 * applying GitHub's concurrency rules: a new run in a group cancels the
 * in-progress run when cancel-in-progress is true, and always cancels an
 * older pending run (a group holds one running and one pending run).
 */
function replay(events: Event[], wf: Workflow = workflow): Run[] {
  const [, wfJob] = Object.entries(wf.jobs)[0];
  const runs: Run[] = [];
  const groups = new Map<string, Run[]>();
  events.forEach((event, i) => {
    const ctx = context(event, 1000 + i);
    const triggered = wf.on.pull_request_target.types.includes(event.action);
    const run: Run = { event, triggered, jobRuns: false, cancelled: false };
    runs.push(run);
    if (!triggered) return;
    run.jobRuns = jobRuns(wfJob.if, ctx);
    for (const level of [settings(wf.concurrency, ctx), run.jobRuns ? settings(wfJob.concurrency, ctx) : null]) {
      if (level === null) continue;
      const members = (groups.get(level.group) ?? []).filter((r) => !r.cancelled);
      const [running, ...pending] = members;
      for (const older of pending) older.cancelled = true;
      if (running && level.cancel) running.cancelled = true;
      groups.set(level.group, [...members.filter((r) => !r.cancelled), run]);
    }
  });
  return runs.filter((r) => r.triggered);
}

const pr = (labels: string[] = [], assignees: string[] = []): PullRequest => ({ number: 1266, labels, assignees });

describe(`${WORKFLOW} (issue #1352)`, () => {
  test('still assigns on opened and re-checks on labeled', () => {
    expect(workflow.on.pull_request_target.types).toEqual(['opened', 'labeled']);
    expect(job.uses).toMatch(/^lgtm-hq\/lgtm-ci\/\.github\/workflows\/reusable-pr-auto-assign\.yml@[0-9a-f]{40}$/);
  });

  // What guards the behaviour: the workflow declares no concurrency group at
  // either level (asserted directly below) and the job condition skips a
  // `labeled` event on an assigned PR. The burst replays below can only fail
  // if a group comes back; the next test proves the replay does catch that.
  test('declares no concurrency group at workflow or job level', () => {
    expect(workflow).not.toHaveProperty('concurrency');
    expect(job).not.toHaveProperty('concurrency');
  });

  test.each([
    ['cancel-in-progress true (the old workflow)', true, [true, true, false]],
    ['cancel-in-progress false (pending runs are still replaced)', false, [false, true, false]],
  ])('the replay detects cancellation under a per-PR group with %s', (_, cancel, expected) => {
    const grouped: Workflow = {
      ...workflow,
      concurrency: { group: 'pr-auto-assign-${{ github.event.pull_request.number }}', 'cancel-in-progress': cancel },
    };
    const runs = replay(
      [
        { action: 'opened', pr: pr() },
        { action: 'labeled', pr: pr(['dependencies']) },
        { action: 'labeled', pr: pr(['dependencies', 'renovate']) },
      ],
      grouped,
    );
    expect(runs.map((r) => r.cancelled)).toEqual(expected);
  });

  test('a Renovate burst (opened, then two labels) cancels no run', () => {
    const runs = replay([
      { action: 'opened', pr: pr() },
      { action: 'labeled', pr: pr(['dependencies']) },
      { action: 'labeled', pr: pr(['dependencies', 'renovate']) },
    ]);
    expect(runs.map((r) => r.cancelled)).toEqual([false, false, false]);
    expect(runs[0].jobRuns).toBe(true);
  });

  test('a release PR labeled release-bump just after opening cancels no run', () => {
    const runs = replay([
      { action: 'opened', pr: pr() },
      { action: 'labeled', pr: pr(['release-bump']) },
    ]);
    expect(runs.map((r) => r.cancelled)).toEqual([false, false]);
    expect(runs[1].jobRuns).toBe(false);
  });

  test.each([
    ['opened', ['release-bump']],
    ['labeled', ['release-bump']],
    ['labeled', ['release-bump', 'dependencies']],
  ])('skips release-bump PRs (%s with %j)', (action, labels) => {
    const [run] = replay([{ action, pr: pr(labels) }]);
    expect(run.jobRuns).toBe(false);
  });

  test('a label added to an already assigned PR starts no assignment', () => {
    const [run] = replay([{ action: 'labeled', pr: pr(['bug'], ['TurboCoder13']) }]);
    expect(run.jobRuns).toBe(false);
  });

  test('a label added to a PR that is still unassigned retries the assignment', () => {
    const [run] = replay([{ action: 'labeled', pr: pr(['bug']) }]);
    expect(run.jobRuns).toBe(true);
  });

  test('opened always assigns, even if the payload already lists an assignee', () => {
    const [run] = replay([{ action: 'opened', pr: pr([], ['TurboCoder13']) }]);
    expect(run.jobRuns).toBe(true);
  });

  test('a long burst of label events cancels nothing', () => {
    const events: Event[] = [{ action: 'opened', pr: pr() }];
    for (let i = 0; i < 6; i += 1) events.push({ action: 'labeled', pr: pr([`l${i}`]) });
    expect(replay(events).filter((r) => r.cancelled)).toEqual([]);
  });

  test(`job "${jobId}" is not hidden from the aggregate gate`, () => {
    // A skipped job reports `skipped`, which the gate accepts; nothing here may
    // turn a real failure into a pass.
    const raw = readFileSync(join(ROOT, WORKFLOW), 'utf8');
    expect(raw).not.toMatch(/continue-on-error/);
  });
});

describe('concurrent assignment runs are idempotent', () => {
  // Concurrent runs are now allowed, so two runs can both assign before
  // either sees the other's result. lgtm-ci's assign-codeowner.sh picks a
  // random individual CODEOWNER; with exactly one individual owner every run
  // picks the same login, and adding an existing assignee or reviewer is a
  // no-op, so a burst leaves one assignee. Adding a second individual owner
  // breaks that and must revisit this workflow (#1352).
  const codeowners = readFileSync(join(ROOT, '.github/CODEOWNERS'), 'utf8');
  const individuals = [
    ...new Set(
      codeowners
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .flatMap((line) => line.match(/@[A-Za-z0-9_/-]+/g) ?? [])
        .map((handle) => handle.slice(1))
        .filter((login) => /^[A-Za-z0-9_-]+$/.test(login)),
    ),
  ];

  test('CODEOWNERS names exactly one individual owner', () => {
    expect(individuals).toEqual(['TurboCoder13']);
  });

  test('the release workflow assigns the same owner', () => {
    const catchAll = /^\*\s+@(\S+)/m.exec(codeowners)?.[1];
    expect(catchAll).toBe(individuals[0]);
  });
});
