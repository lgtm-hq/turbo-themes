import { describe, expect, test } from 'vitest';
import { evaluate, jobRuns, render } from './helpers/gha-expression';
import { NEXT, SUITE } from './helpers/release-sandbox';
import { loadVersionPrWorkflow, stepsContext } from './helpers/release-workflow';
import type { WorkflowStep } from './helpers/release-workflow';

// Wiring of .github/workflows/release-version-pr.yml (#1227). Conditions and
// expressions are evaluated from the YAML through the shared expression
// helper against tables of step states, instead of restating their text.
// Literal assertions remain only for contracts with code outside the
// workflow: script paths, values a script reads, and the concurrency policy.

const workflow = loadVersionPrWorkflow();
const { steps } = workflow;
// Actions reads a step output that was never set as an empty string.
const AS_ACTIONS = { missing: '' };

function indexOf(id: string): number {
  return steps.findIndex((st) => st.id === id);
}

function step(id: string): WorkflowStep {
  const found = steps.find((st) => st.id === id);
  if (!found) throw new Error(`no step with id ${id}`);
  return found;
}

function named(name: string): WorkflowStep {
  const found = steps.find((st) => st.name === name);
  if (!found) throw new Error(`no step named ${name}`);
  return found;
}

function runs(target: WorkflowStep, flat: Record<string, string>): boolean {
  return jobRuns(target.if, stepsContext(flat), AS_ACTIONS);
}

function envValue(target: WorkflowStep, key: string): string {
  const value = target.env?.[key];
  if (value === undefined) throw new Error(`step ${target.id ?? target.name} has no env ${key}`);
  return value;
}

function renderEnv(target: WorkflowStep, key: string, flat: Record<string, string>): string {
  return render(envValue(target, key), stepsContext(flat), AS_ACTIONS);
}

const PUBLISHING = {
  'steps.guard.outputs.is_release': 'false',
  'steps.version.outputs.bump_needed': 'true',
};

describe('release-version-pr.yml wiring', SUITE, () => {
  test('one step computes, regenerates and revalidates; publication is gated on it', () => {
    expect(step('version').run).toBe('./scripts/ci/prepare-version-pr.sh');
    expect(steps.some((st) => st.run?.includes('compute-next-version'))).toBe(false);
    expect(steps.some((st) => st.run?.includes('regenerate-release-artifacts'))).toBe(false);
    expect(indexOf('pr_check')).toBe(indexOf('version') + 1);
    expect(indexOf('create_pr')).toBe(indexOf('pr_check') + 1);
    expect(step('pr_check').run).toBe('./scripts/ci/revalidate-version-pr.sh');
    // FAIL_ON_STALE is the script's input contract, not a restated expression.
    expect(envValue(step('pr_check'), 'FAIL_ON_STALE')).toBe('true');
    const prepared = { 'steps.version.outputs.candidate_tree': 'tree-1', 'steps.version.outputs.base_sha': 'base-1' };
    expect(renderEnv(step('pr_check'), 'CANDIDATE_TREE', prepared)).toBe('tree-1');
    expect(renderEnv(step('pr_check'), 'EXPECTED_BASE_SHA', prepared)).toBe('base-1');
  });

  test.each([
    ['prepare decided to publish', { 'steps.version.outputs.publish': 'true' }, true],
    ['prepare decided not to publish', { 'steps.version.outputs.publish': 'false' }, false],
    ['prepare failed (no outputs)', {}, false],
  ])('the open-PR check runs only when %s -> %s', (_label, state, expected) => {
    expect(runs(step('pr_check'), { ...PUBLISHING, ...state })).toBe(expected);
  });

  test.each([
    ['the PR check decided to publish', { 'steps.pr_check.outputs.publish': 'true' }, true],
    ['an equivalent PR is open', { 'steps.pr_check.outputs.publish': 'false' }, false],
    ['the PR check failed (no outputs)', { 'steps.version.outputs.publish': 'true' }, false],
  ])('create-pull-request runs only when %s -> %s', (_label, state, expected) => {
    expect(runs(step('create_pr'), { ...PUBLISHING, ...state })).toBe(expected);
  });

  test('revalidates the exact local branch before the push retry', () => {
    expect(indexOf('revalidate_retry')).toBeLessThan(indexOf('push_retry'));
    const state = { 'steps.version.outputs.base_sha': 'base-1', 'steps.version.outputs.next_version': NEXT };
    expect(renderEnv(step('revalidate_retry'), 'EXPECTED_BASE_SHA', state)).toBe('base-1');
    expect(renderEnv(step('revalidate_retry'), 'CANDIDATE_REF', state)).toBe(`refs/heads/release/version-${NEXT}`);
  });

  test.each([
    ['the retry revalidation allows it', { 'steps.revalidate_retry.outputs.publish': 'true' }, true],
    ['the retry revalidation found nothing to publish', { 'steps.revalidate_retry.outputs.publish': 'false' }, false],
    ['the retry revalidation failed (no outputs)', {}, false],
  ])('after a failed create, the push retry runs only when %s -> %s', (_label, state, expected) => {
    expect(runs(step('push_retry'), { ...PUBLISHING, 'steps.create_pr.outcome': 'failure', ...state })).toBe(expected);
  });

  describe('changed failure condition: green only after a positive benign no-op', () => {
    const failStep = named('Fail if push could not be completed');
    const pushFailed = envValue(named('Generate Version PR Summary'), 'PUSH_FAILED');
    const failed = { 'steps.create_pr.outcome': 'failure' };

    test.each([
      ['retry revalidation failed (no outputs)', { 'steps.push_retry.outcome': 'skipped' }, true],
      ['retry revalidation skipped (no outputs)', {}, true],
      ['retry revalidation found main stale', { 'steps.revalidate_retry.outputs.benign_noop': 'false' }, true],
      [
        'retry push failed',
        { 'steps.revalidate_retry.outputs.benign_noop': 'false', 'steps.push_retry.outcome': 'failure' },
        true,
      ],
      ['already shipped or equivalent PR open', { 'steps.revalidate_retry.outputs.benign_noop': 'true' }, false],
      ['retry push succeeded', { 'steps.push_retry.outcome': 'success' }, false],
    ])('%s -> fails: %s', (_label, state, fails) => {
      expect(runs(failStep, { ...failed, ...state })).toBe(fails);
      // The summary's PUSH_FAILED must agree with the step that fails the job.
      expect(evaluate(pushFailed, stepsContext({ ...failed, ...state }), AS_ACTIONS)).toBe(fails);
    });

    test.each([
      ['the PR check failed', { 'steps.pr_check.outcome': 'failure' }, true],
      ['the post-publication check failed', { 'steps.verify_published.outcome': 'failure' }, true],
      ['both checks succeeded', { 'steps.pr_check.outcome': 'success', 'steps.verify_published.outcome': 'success' }, false],
      ['both checks were skipped', { 'steps.pr_check.outcome': 'skipped', 'steps.verify_published.outcome': 'skipped' }, false],
    ])('the summary reports a failed check when %s -> %s', (_label, state, expected) => {
      const checkFailed = envValue(named('Generate Version PR Summary'), 'CHECK_FAILED');
      expect(evaluate(checkFailed, stepsContext(state), AS_ACTIONS)).toBe(expected);
    });
  });

  test.each([
    ['created by create-pull-request', { 'steps.create_pr.outputs.pull-request-number': '11' }, '11'],
    ['recovered by the push retry', { 'steps.push_retry.outputs.pull-request-number': '12' }, '12'],
    ['equivalent, found by the retry revalidation', { 'steps.revalidate_retry.outputs.equivalent_pr': '13' }, '13'],
    ['equivalent, found before publishing', { 'steps.pr_check.outputs.equivalent_pr': '14' }, '14'],
  ])('a PR %s is verified, and review and auto-merge get its number', (_label, state, number) => {
    expect(runs(step('verify_published'), state)).toBe(true);
    for (const target of [step('verify_published'), named('Request CODEOWNER review'), named('Enable auto-merge')]) {
      expect(renderEnv(target, 'PR_NUMBER', state), target.name).toBe(number);
    }
  });

  test('no PR number at all skips verification', () => {
    expect(runs(step('verify_published'), {})).toBe(false);
  });

  test('the token reaches the release scripts only under its dedicated name', () => {
    for (const id of ['pr_check', 'revalidate_retry', 'verify_published']) {
      expect(renderEnv(step(id), 'RELEASE_GH_TOKEN', { 'steps.app-token.outputs.token': 'app-token-value' }), id).toBe(
        'app-token-value',
      );
      expect(step(id).env?.GH_TOKEN, id).toBeUndefined();
    }
  });

  const TOKEN_REF = /steps\.app-token|secrets\.|github\.token/;
  const BUILD_CODE = /\bbun\b|\bnpm\b|\bnode\b|compute-next-version|regenerate-release-artifacts|prepare-version-pr/;

  test('the step that runs build code references no token at all', () => {
    const prepareStep = step('version');
    expect(prepareStep.run).toBe('./scripts/ci/prepare-version-pr.sh');
    for (const [key, value] of Object.entries({ ...prepareStep.env, ...prepareStep.with })) {
      expect(String(value), key).not.toMatch(TOKEN_REF);
    }
    expect(JSON.stringify(prepareStep)).not.toMatch(TOKEN_REF);
  });

  test('no token-bearing step runs build code', () => {
    const bearing = steps.filter((st) => TOKEN_REF.test(JSON.stringify({ env: st.env, with: st.with })));
    expect(bearing.map((st) => st.id ?? st.name)).toEqual(
      expect.arrayContaining(['pr_check', 'revalidate_retry', 'verify_published', 'create_pr']),
    );
    for (const st of bearing) {
      expect(st.run ?? '', st.id ?? st.name).not.toMatch(BUILD_CODE);
    }
  });

  test('every PR, including an equivalent open one, is verified before review and auto-merge', () => {
    const review = named('Request CODEOWNER review');
    const autoMerge = named('Enable auto-merge');
    expect(indexOf('verify_published')).toBeLessThan(steps.indexOf(review));
    expect(steps.indexOf(review)).toBeLessThan(steps.indexOf(autoMerge));
  });

  test.each([
    ['own and open', { 'steps.verify_published.outputs.own': 'true', 'steps.verify_published.outputs.closed': 'false' }, true],
    ['closed as a duplicate', { 'steps.verify_published.outputs.own': 'true', 'steps.verify_published.outputs.closed': 'true' }, false],
    ['not this workflow\'s PR', { 'steps.verify_published.outputs.own': 'false' }, false],
    ['not verified (no outputs)', {}, false],
  ])('review is requested for a PR that is %s -> %s', (_label, state, expected) => {
    expect(runs(named('Request CODEOWNER review'), state)).toBe(expected);
  });

  test.each([
    ['ready', { 'steps.verify_published.outputs.ready': 'true' }, true],
    ['stale', { 'steps.verify_published.outputs.ready': 'false', 'steps.verify_published.outputs.stale': 'true' }, false],
    ['not verified (no outputs)', {}, false],
  ])('auto-merge is enabled for a PR that is %s -> %s', (_label, state, expected) => {
    expect(runs(named('Enable auto-merge'), state)).toBe(expected);
  });

  test('keeps runs serialised without relying on cancellation', () => {
    // The concurrency policy is itself the contract with GitHub.
    expect(workflow.concurrency).toEqual({ group: 'release-version-pr', 'cancel-in-progress': false });
  });
});
