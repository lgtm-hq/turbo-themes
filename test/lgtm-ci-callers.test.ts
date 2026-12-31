import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';

// How this repository calls lgtm-ci's workflows (lgtm-hq/lgtm-ci#2188).

const WORKFLOWS = join(__dirname, '../.github/workflows');
const PREFIX = 'lgtm-hq/lgtm-ci/.github/workflows/';

type Job = { uses?: string; with?: Record<string, unknown> };

const callers = readdirSync(WORKFLOWS)
  .filter((file) => /\.ya?ml$/.test(file))
  .flatMap((file) => {
    const { jobs } = load(readFileSync(join(WORKFLOWS, file), 'utf8')) as { jobs: Record<string, Job> };
    return Object.entries(jobs)
      .filter(([, job]) => job.uses?.startsWith(PREFIX))
      .map(([id, job]) => ({ name: `${file}#${id}`, file, uses: job.uses ?? '', inputs: job.with ?? {} }));
  });

describe('callers of lgtm-ci workflows', () => {
  test('leave out the inputs lgtm-ci deprecates', () => {
    expect(callers.length).toBeGreaterThan(0);
    // The scripts of a workflow follow the pin in `uses`.
    const deprecated = callers.filter(({ inputs }) => 'tooling-ref' in inputs || 'node-version-matrix' in inputs);
    expect(deprecated.map(({ name }) => name)).toEqual([]);
  });

  test.each(['results-artifact-name', 'report-artifact-name'])(
    'every browser test call of one run has its own %s',
    (input) => {
      const calls = callers.filter(({ uses }) => uses.startsWith(`${PREFIX}reusable-test-e2e-playwright.yml@`));
      expect(calls.length).toBeGreaterThan(1);
      const names = calls.map(({ file, inputs }) => `${file} ${String(inputs[input])}`);
      expect(names.filter((name) => name.endsWith(' undefined'))).toEqual([]);
      expect(new Set(names).size).toBe(calls.length);
    },
  );
});
