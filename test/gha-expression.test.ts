import { describe, expect, test } from 'vitest';
import { evaluate, jobRuns, jobStatus, render, stepsContext } from './helpers/gha-expression';

const ctx = {
  github: {
    event: {
      action: 'labeled',
      pull_request: { labels: [{ name: 'Bug' }, { name: 'ci' }], assignees: [] as unknown[], number: 7 },
    },
  },
};

describe('gha-expression helper', () => {
  test.each([
    ["${{ github.event.action == 'labeled' }}", true],
    ["github.event.action != 'LABELED'", false],
    ["contains(github.event.pull_request.labels.*.name, 'bug')", true],
    ["!contains(github.event.pull_request.labels.*.name, 'release-bump')", true],
    ["toJSON(github.event.pull_request.assignees) == '[]'", true],
    ["startsWith('release/version-1', 'release/')", true],
    ['github.event.pull_request.labels[1].name', 'ci'],
    ["github.event.missing || 'fallback'", 'fallback'],
    ["(false || true) && 'yes'", 'yes'],
    ["'it''s'", "it's"],
    ['github.event.pull_request.number == 7', true],
    ['null == github.event.nothing', true],
    ["toJson(github.event.pull_request.assignees) == '[]'", true],
  ])('%s', (expression, expected) => {
    expect(evaluate(expression, ctx)).toBe(expected);
  });

  test('! binds tighter than == (GitHub operator precedence)', () => {
    // (!'labeled') == 'opened' -> false == 'opened'; GitHub coerces, this
    // helper refuses the mixed comparison rather than guess.
    expect(() => evaluate("!github.event.action == 'opened'", ctx)).toThrow(/mixed types/);
    expect(evaluate('!github.event.missing == true', ctx)).toBe(true);
    expect(evaluate('!github.event.action == false', ctx)).toBe(true);
    expect(evaluate("!(github.event.action == 'opened')", ctx)).toBe(true);
  });

  test.each([
    ['7 == ' + "'7'"],
    ["github.event.pull_request.number == '7'"],
    ["true == 'true'"],
    ["contains(github.event.pull_request.labels.*.name, 7)"],
  ])('refuses a mixed-type comparison instead of answering wrongly: %s', (expression) => {
    expect(() => evaluate(expression, ctx)).toThrow(/mixed types/);
  });

  test('null and a missing property still compare equal', () => {
    expect(evaluate('github.event.nothing == null', ctx)).toBe(true);
    expect(evaluate('github.event.nothing != null', ctx)).toBe(false);
  });

  test('an absent condition runs the job', () => {
    expect(jobRuns(undefined, ctx)).toBe(true);
    expect(jobRuns("''", ctx)).toBe(false);
  });

  test.each(['format(1)', "github.event.action > 'a'", "'open", 'a b', '('])('rejects %s', (expression) => {
    expect(() => evaluate(expression, ctx)).toThrow();
  });
});

describe('gha-expression helper: step outputs with missing as empty string', () => {
  const steps = { steps: { a: { outcome: 'failure', outputs: { n: '7' } }, b: { outcome: 'skipped', outputs: {} } } };
  const asEmpty = { missing: '' };

  test.each([
    ["steps.b.outputs.n != 'true'", true],
    ["steps.b.outputs.n == ''", true],
    ["steps.nothing.outputs.n == ''", true],
    ['steps.b.outputs.n || steps.a.outputs.n', '7'],
    ['steps.b.outputs.n || steps.nothing.outputs.n', ''],
    ["steps.a.outcome == 'failure' || steps.b.outcome == 'failure'", true],
  ])('%s', (expression, expected) => {
    expect(evaluate(expression, steps, asEmpty)).toBe(expected);
  });

  test('without the option a missing output stays null and a string comparison is refused', () => {
    expect(evaluate('steps.b.outputs.n', steps)).toBeUndefined();
    expect(() => evaluate("steps.b.outputs.n != 'true'", steps)).toThrow(/mixed types/);
  });

  test('jobRuns accepts the same option', () => {
    expect(jobRuns("steps.b.outputs.n != 'true'", steps, asEmpty)).toBe(true);
  });
});

describe('gha-expression helper: render', () => {
  test.each([
    ['release/version-${{ steps.a.outputs.n }}', 'release/version-7'],
    ['${{ steps.b.outputs.n || steps.a.outputs.n }}', '7'],
    ['plain', 'plain'],
    ['${{ steps.b.outputs.n }}', ''],
  ])('%s', (template, expected) => {
    const steps = { steps: { a: { outputs: { n: '7' } }, b: { outputs: {} } } };
    expect(render(template, steps, { missing: '' })).toBe(expected);
  });

  test('renders a null result as an empty string, as Actions does', () => {
    expect(render('x${{ github.nothing }}y', { github: {} })).toBe('xy');
  });
});

describe('gha-expression helper: status functions', () => {
  const ok = { failed: false, cancelled: false };
  const failed = { failed: true, cancelled: false };
  const cancelled = { failed: false, cancelled: true };

  test.each([
    ['success()', ok, true],
    ['success()', failed, false],
    ['success()', cancelled, false],
    ['failure()', failed, true],
    ['failure()', ok, false],
    ['cancelled()', cancelled, true],
    ['!cancelled()', failed, true],
    ['always()', cancelled, true],
  ])('%s with %o is %s', (expression, status, expected) => {
    expect(evaluate(expression, {}, { status })).toBe(expected);
  });

  test('without the status option a status function is refused', () => {
    expect(() => evaluate('always()', {})).toThrow(/status option/);
  });

  test.each([
    ["github.event_name == 'push'", failed, false],
    ["github.event_name == 'push'", ok, true],
    [undefined, failed, false],
    ["!cancelled() && github.event_name == 'push'", failed, true],
    ["${{ !cancelled() && github.event_name == 'push' }}", cancelled, false],
    ["'success()'", failed, false],
  ])('jobRuns applies the implicit success(): %s with %o is %s', (condition, status, expected) => {
    expect(jobRuns(condition, { github: { event_name: 'push' } }, { status })).toBe(expected);
  });
});

describe('gha-expression helper: a job\'s status from its needs', () => {
  const needs = (...results: string[]) => Object.fromEntries(results.map((result, i) => [`j${i}`, { result }]));
  const push = { github: { event_name: 'push' } };

  test.each([
    [['success', 'success'], true],
    [['success', 'failure'], false],
    [['success', 'skipped'], false],
    [['success', 'cancelled'], false],
    [[], true],
  ])('without a status function the job runs only when every need succeeded: %j -> %s', (results, expected) => {
    expect(jobRuns("github.event_name == 'push'", push, { status: jobStatus(needs(...results)) })).toBe(expected);
    expect(jobRuns(undefined, push, { status: jobStatus(needs(...results)) })).toBe(expected);
  });

  test('a cancelled run stops a job without a status function, not one with always()', () => {
    const status = jobStatus(needs('success'), true);
    expect(jobRuns("github.event_name == 'push'", push, { status })).toBe(false);
    expect(jobRuns("always() && github.event_name == 'push'", push, { status })).toBe(true);
  });

  test.each([
    [['failure'], true],
    [['skipped'], false],
    [['cancelled'], false],
  ])('failure() sees only failed needs: %j -> %s', (results, expected) => {
    expect(evaluate('failure()', {}, { status: jobStatus(needs(...results)) })).toBe(expected);
  });

  test.each(['failure', 'skipped', 'cancelled'])('always() runs the job after a %s need', (result) => {
    expect(jobRuns("always() && github.event_name == 'push'", push, { status: jobStatus(needs(result)) })).toBe(true);
  });
});

describe('gha-expression helper: stepsContext', () => {
  test('nests flat paths, sharing common prefixes', () => {
    expect(stepsContext({ 'steps.a.outcome': 'success', 'steps.a.outputs.x': '1', 'steps.b.outcome': 'failure' })).toEqual({
      steps: { a: { outcome: 'success', outputs: { x: '1' } }, b: { outcome: 'failure' } },
    });
  });

  test('feeds the evaluator', () => {
    expect(jobRuns("steps.pipeline.outcome == 'failure'", stepsContext({ 'steps.pipeline.outcome': 'failure' }))).toBe(true);
  });

  test.each(['', 'steps.', 'steps..outcome', '.a'])('refuses the path %j with an empty segment', (path) => {
    expect(() => stepsContext({ [path]: 'x' })).toThrow('empty context path segment');
  });

  test.each([
    [{ 'steps.a': 'x', 'steps.a.outcome': 'y' }],
    [{ 'steps.a.outcome': 'y', 'steps.a': 'x' }],
  ])('refuses a path that collides with another in either order: %j', (flat) => {
    expect(() => stepsContext(flat)).toThrow('conflicting context path');
  });
});
