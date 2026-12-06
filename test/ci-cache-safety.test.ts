import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';
import { analyze } from './helpers/ci-cache-safety/analyze';
import { loadRepo } from './helpers/ci-cache-safety/repo';

// Issue #1473: the cache rules in test/helpers/ci-cache-safety/, applied to
// this repository's workflows, composite actions and Pages bundle manifest.
// Detector gaps are covered by the ci-cache-safety-*.test.ts fixture files.

const ROOT = join(__dirname, '..');
const VALIDATE_CACHE = join(ROOT, 'scripts/ci/validate-setup-env-cache.sh');

const repo = loadRepo(ROOT);
const findings = analyze(repo);

type Step = { uses?: string; if?: string; with?: Record<string, unknown> };
const setupEnv = load(repo.actions['.github/actions/setup-env']) as {
  inputs: Record<string, { default?: string }>;
  runs: { steps: Step[] };
};

describe('cache steps (issue #1473)', () => {
  test('no workflow or action caches node_modules', () => {
    expect(findings.nodeModules).toEqual([]);
  });

  test('no credential-holding job or local action restores by prefix', () => {
    expect(findings.prefixRestore).toEqual([]);
  });

  test('publishing jobs, report producers and their build jobs restore no tool cache', () => {
    expect(findings.publishingCache).toEqual([]);
  });

  test('setup-env caches nothing unless a caller opts in', () => {
    expect(setupEnv.inputs.cache.default).toBe('false');
    const steps = setupEnv.runs.steps;
    const find = (action: string): Step | undefined => steps.find((s) => (s.uses ?? '').split('@')[0] === action);
    expect(find('oven-sh/setup-bun')?.with?.['no-cache']).toBe("${{ inputs.cache != 'true' }}");
    expect(find('actions/setup-node')?.with?.['package-manager-cache']).toBe(false);
    expect(find('ruby/setup-ruby')?.with?.['bundler-cache']).toBe("${{ inputs.cache == 'true' }}");
    expect(find('astral-sh/setup-uv')?.with?.['enable-cache']).toBe("${{ inputs.cache == 'true' }}");
    const cacheSteps = steps.filter((s) => (s.uses ?? '').startsWith('actions/cache'));
    expect(cacheSteps).toHaveLength(1);
    expect(cacheSteps[0].if).toBe("inputs.cache == 'true'");
    expect(cacheSteps[0].with?.path).toBe('~/.bun/install/cache');
  });

  test('every setup-env caller that opts into caching says why', () => {
    const missing: string[] = [];
    for (const [file, text] of Object.entries(repo.workflows)) {
      const lines = text.split('\n');
      lines.forEach((line, i) => {
        if (/^\s+cache: '?true'?\s*$/.test(line) && !/^\s+#/.test(lines[i - 1] ?? '')) {
          missing.push(`${file}:${i + 1}`);
        }
      });
    }
    expect(missing).toEqual([]);
  });

  test.each([
    ['true', 0],
    ['false', 0],
    // Removed with the PyPI build/publish split (#1347).
    ['bun-packages', 1],
    ['yes', 1],
    ['', 1],
  ])('setup-env cache mode %j exits %i', (mode, status) => {
    const result = spawnSync('bash', [VALIDATE_CACHE, mode], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(status);
  });
});

describe('job classification (issue #1473)', () => {
  test('every Pages bundle resolves to the job that produces it', () => {
    expect(findings.unresolvedBundles).toEqual([]);
    expect(findings.producers).toEqual({
      'coverage-html': ['quality-ci-main.yml#reporting'],
      'lighthouse-reports': ['reporting-lighthouse-ci.yml#lhci'],
      'examples-playwright-report': ['quality-examples.yml#test-examples'],
      'coverage-python-html': ['quality-coverage-multi.yml#coverage-ubuntu'],
      'coverage-ruby-html': ['quality-coverage-multi.yml#coverage-ubuntu'],
      'coverage-swift-html': ['quality-coverage-multi.yml#coverage-swift'],
    });
  });

  test('the detector finds the publishing jobs', () => {
    for (const key of [
      'publish-python.yml#publish',
      'publish-python.yml#build',
      'publish-npm.yml#publish',
      'publish-npm.yml#build',
      'publish-gem.yml#build',
      'publish-npm-test.yml#publish',
      'release-auto-tag.yml#auto-tag',
      'maintenance-renovate-theme-sync-publish.yml#publish',
      'quality-ci-main.yml#reporting',
      'reporting-lighthouse-ci.yml#lhci',
      'quality-coverage-multi.yml#coverage-ubuntu',
      'quality-examples.yml#test-examples',
    ]) {
      expect(findings.publishingJobs, key).toContain(key);
    }
    // needs: only for ordering; test-examples consumes none of their output.
    expect(findings.publishingJobs).not.toContain('quality-examples.yml#build-examples');
    expect(findings.credentialJobs).toContain('reporting-link-monitoring.yml#validate-external-links');
    // A reusable call (#1526): it passes the release App's secrets on; its
    // steps, caches included, are lgtm-ci's and checked there.
    expect(findings.credentialJobs).toContain('release-version-pr.yml#version-pr');
  });

  // Issue #1499: every job's dependencies and local actions are ones the
  // detector can read. (Jobs with no permissions block are still treated as
  // publishing; requiring every job to declare permissions is left to lintro.)
  test('no job has dependencies or local actions the detector cannot read', () => {
    expect(findings.unanalysable).toEqual([]);
  });
});
