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

  test('an absent condition runs the job', () => {
    expect(jobRuns(undefined, ctx)).toBe(true);
    expect(jobRuns("''", ctx)).toBe(false);
  });

  test.each(['format(1)', "github.event.action > 'a'", "'open", 'a b', '('])('rejects %s', (expression) => {
    expect(() => evaluate(expression, ctx)).toThrow();
  });
});
