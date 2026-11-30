import { describe, expect, test } from 'vitest';
import { evaluate, jobRuns } from './helpers/gha-expression';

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
