import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';
import { isRecord } from './helpers/ci-cache-safety/records';
import { loadRepo } from './helpers/ci-cache-safety/repo';
import { render } from './helpers/gha-expression';
import { ROOT } from './helpers/release-version-pr-caller';

// Issue #1350: GitHub retains only one running and one pending run in a
// concurrency group. Even cancel-in-progress: false loses an older pending
// main run when a third push arrives. Evaluate the callers' real expressions
// so every admitted main run has an independent group, including repeats of
// one SHA, while obsolete PR heads retain their bounded per-PR group.

interface ValidationWorkflow {
  file: string;
  name: string;
  triggers: Record<string, unknown>;
  group: string;
}

const repo = loadRepo(ROOT);
const workflows = Object.entries(repo.workflows).flatMap(([file, raw]): ValidationWorkflow[] => {
  if (!/^(quality-|security-|reporting-)/.test(file)) return [];
  const parsed: unknown = load(raw);
  if (!isRecord(parsed) || !isRecord(parsed.on)) throw new Error(`${file}: expected workflow triggers`);
  if (!Object.hasOwn(parsed.on, 'push')) return [];
  const push = parsed.on.push;
  if (isRecord(push) && Array.isArray(push.branches) && !push.branches.includes('main')) return [];
  if (isRecord(push) && push.tags !== undefined && push.branches === undefined) return [];
  if (typeof parsed.name !== 'string' || !isRecord(parsed.concurrency) || typeof parsed.concurrency.group !== 'string') {
    throw new Error(`${file}: expected workflow name and concurrency group`);
  }
  return [{ file, name: parsed.name, triggers: parsed.on, group: parsed.concurrency.group }];
});

function context(event: string, runId: number, sha = 'a'.repeat(40), ref = 'refs/heads/main') {
  return { github: { event_name: event, run_id: String(runId), sha, ref } };
}

// GitHub compares concurrency groups case-insensitively.
const group = (workflow: ValidationWorkflow, ctx: ReturnType<typeof context>): string =>
  render(workflow.group, ctx).toLowerCase();

describe('main validation retains every admitted run (issue #1350)', () => {
  test('the inventory covers every Pages report producer', () => {
    expect(workflows.length).toBeGreaterThan(0);
    const names = new Set(workflows.map((workflow) => workflow.name));
    expect(repo.manifest?.bundles.length).toBeGreaterThan(0);
    for (const bundle of repo.manifest?.bundles ?? []) expect(names.has(bundle.workflow), bundle.workflow).toBe(true);
  });

  test.each(workflows)('$file: three quick main pushes cannot replace a running or pending source validation', (workflow) => {
    const groups = ['a', 'b', 'c'].map((sha, i) => group(workflow, context('push', 1000 + i, sha.repeat(40))));
    expect(new Set(groups).size).toBe(groups.length);
  });

  test.each(workflows)('$file: repeated same-SHA pushes also retain separate validation records', (workflow) => {
    const groups = [1000, 1001, 1002].map((runId) => group(workflow, context('push', runId)));
    expect(new Set(groups).size).toBe(groups.length);
  });

  test.each(workflows.filter((workflow) => Object.hasOwn(workflow.triggers, 'pull_request')))(
    '$file: superseded heads of one PR share a group, isolated from other PRs and main',
    (workflow) => {
      const before = group(workflow, context('pull_request', 2000, 'a'.repeat(40), 'refs/pull/42/merge'));
      const after = group(workflow, context('pull_request', 2001, 'b'.repeat(40), 'refs/pull/42/merge'));
      expect(before).toBe(after);
      expect(after).not.toBe(group(workflow, context('pull_request', 2002, 'b'.repeat(40), 'refs/pull/43/merge')));
      expect(after).not.toBe(group(workflow, context('push', 2003, 'b'.repeat(40))));
    },
  );

  test.each(workflows.filter((workflow) => Object.hasOwn(workflow.triggers, 'merge_group')))(
    '$file: separate merge-queue obligations cannot replace each other',
    (workflow) => {
      const ref = 'refs/heads/gh-readonly-queue/main/pr-42';
      expect(group(workflow, context('merge_group', 3000, 'a'.repeat(40), ref)))
        .not.toBe(group(workflow, context('merge_group', 3001, 'b'.repeat(40), ref)));
    },
  );

  test.each(workflows.filter((workflow) => Object.hasOwn(workflow.triggers, 'workflow_dispatch') || Object.hasOwn(workflow.triggers, 'schedule')))(
    '$file: manual or scheduled validation cannot displace a main push',
    (workflow) => {
      const events = ['workflow_dispatch', 'schedule'].filter((event) => Object.hasOwn(workflow.triggers, event));
      const groups = [group(workflow, context('push', 4000)), ...events.map((event, i) => group(workflow, context(event, 4001 + i)))];
      expect(new Set(groups).size).toBe(groups.length);
    },
  );
});
