import { describe, expect, test } from 'vitest';
import { analyze } from './helpers/ci-cache-safety/analyze';
import { parseWorkflow } from './helpers/ci-cache-safety/parse';
import { EXACT_CACHE, PERMS_OIDC, useLocal, wf } from './helpers/ci-cache-safety/fixtures';
import type { Repo } from './helpers/ci-cache-safety/types';

// Issue #1499 (re-check of PR #1527): a workflow or action whose YAML does
// not have the shape the detector walks is listed as unanalysable, instead
// of throwing or reading as "no cache".

const publishing = (steps: string): string => wf(`  j:\n    runs-on: ubuntu-latest\n${PERMS_OIDC}${steps}`);

describe('issue #1499: documents the detector cannot walk', () => {
  test.each<[string, Repo, string]>([
    ['a workflow that is a list', { workflows: { 'w.yml': '- a\n- b\n' }, actions: {} }, 'w.yml: the workflow is not a mapping'],
    ['a workflow that is not valid YAML', { workflows: { 'w.yml': 'jobs: [\n' }, actions: {} }, 'w.yml: not valid YAML'],
    ['jobs that are a list', { workflows: { 'w.yml': 'on: push\njobs:\n  - j\n' }, actions: {} }, 'w.yml: jobs is not a mapping'],
    ['a job that is a string', { workflows: { 'w.yml': wf('  j: build\n') }, actions: {} }, 'w.yml#j: the job is not a mapping'],
    [
      'a job whose uses: is a list',
      { workflows: { 'w.yml': wf('  j:\n    uses:\n      - ./.github/workflows/x.yml\n') }, actions: {} },
      'w.yml#j: uses is not a string',
    ],
    [
      'a reusable-workflow call whose with: is a string',
      { workflows: { 'w.yml': wf('  j:\n    uses: ./.github/workflows/x.yml\n    with: inputs\n') }, actions: {} },
      'w.yml#j: with is not a mapping',
    ],
    [
      'a job whose outputs: is a list',
      { workflows: { 'w.yml': publishing('    outputs:\n      - id\n    steps: []\n') }, actions: {} },
      'w.yml#j: outputs is not a mapping',
    ],
    ['steps that are a string', { workflows: { 'w.yml': publishing('    steps: run-this\n') }, actions: {} }, 'w.yml#j: steps is not a list'],
    ['a step that is a string', { workflows: { 'w.yml': publishing('    steps:\n      - just-text\n') }, actions: {} }, 'w.yml#j: step 1 is not a mapping'],
    [
      'a with: that is a string',
      { workflows: { 'w.yml': publishing(`    steps:\n${EXACT_CACHE.replace(/ {8}with:[\s\S]*$/, '        with: path-and-key\n')}`) }, actions: {} },
      'w.yml#j: step 1: with is not a mapping',
    ],
    [
      'an action that is a list',
      { workflows: { 'w.yml': publishing(`    steps:\n${useLocal('./.github/actions/x')}`) }, actions: { '.github/actions/x': '- a\n' } },
      '.github/actions/x: the action is not a mapping',
    ],
    [
      'an action whose steps are a string',
      { workflows: {}, actions: { '.github/actions/x': 'runs:\n  using: composite\n  steps: run-this\n' } },
      '.github/actions/x: steps is not a list',
    ],
  ])('lists %s as unanalysable', (_name, repo, reason) => {
    const f = analyze(repo);
    expect(f.unanalysable.some((u) => u.startsWith(reason))).toBe(true);
  });

  test('a job using an action that is not a mapping is unanalysable too', () => {
    const f = analyze({
      workflows: { 'w.yml': publishing(`    steps:\n${useLocal('./.github/actions/x')}`) },
      actions: { '.github/actions/x': '- a\n' },
    });
    expect(f.unanalysable).toContain(
      'w.yml#j: uses ./.github/actions/x, which cannot be resolved to a local action in the repository',
    );
  });
});

describe('issue #1546: job-level if, with and outputs', () => {
  test('are read as text, a mapping and text values', () => {
    const text = wf(
      "  j:\n    if: true\n    uses: ./.github/workflows/x.yml\n    with:\n      n: 1\n    outputs:\n      id: 7\n",
    );
    const { wf: parsed, problems } = parseWorkflow('w.yml', text);
    expect(problems).toEqual([]);
    expect(parsed.jobs?.j).toMatchObject({ if: 'true', with: { n: 1 }, outputs: { id: '7' } });
  });

  test('are undefined when the job does not set them', () => {
    const { wf: parsed } = parseWorkflow('w.yml', wf('  j:\n    runs-on: ubuntu-latest\n    steps: []\n'));
    expect(parsed.jobs?.j).toMatchObject({ if: undefined, with: undefined, outputs: undefined });
  });
});
