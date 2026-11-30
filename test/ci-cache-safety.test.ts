import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';

// Issue #1473: an Actions cache entry is trusted by key alone, and anything
// that can write the default branch's cache scope can plant one. These tests
// read every workflow and local composite action and check that
//  - no cache step stores node_modules,
//  - no job holding a credential restores a prefix-matched (restore-keys)
//    entry, directly or through setup-ruby's bundler-cache, and
//  - jobs holding a registry, Pages or App credential, and the jobs that
//    build what they publish, restore no tool cache at all.
// Jobs that call a reusable workflow (lgtm-ci) are configured there and are
// out of scope for this file.

const ROOT = join(__dirname, '..');
const WORKFLOWS_DIR = join(ROOT, '.github/workflows');
const ACTIONS_DIR = join(ROOT, '.github/actions');
const VALIDATE_CACHE = join(ROOT, 'scripts/ci/validate-setup-env-cache.sh');

type Step = { name?: string; uses?: string; if?: string; with?: Record<string, unknown> };
type Job = {
  uses?: string;
  needs?: string | string[];
  permissions?: Record<string, string> | string;
  steps?: Step[];
};
type Workflow = { permissions?: Record<string, string> | string; jobs: Record<string, Job> };

/** Write scopes that let a job publish, deploy, push or mint tokens. */
const PUBLISHING_SCOPES = ['id-token', 'contents', 'pages', 'packages', 'attestations', 'deployments'];

/**
 * Secrets that are credentials but not registry, Pages or App credentials.
 * Jobs holding only these may restore exact-key caches; they still may not
 * restore prefix-matched entries.
 */
const NON_PUBLISHING_SECRETS = new Set(['GITHUB_TOKEN', 'CODECOV_TOKEN']);

/**
 * setup-env `cache` values other than 'false' allowed in publishing jobs,
 * keyed by `<workflow file>#<job>`. Each needs a reason next to the step.
 */
const SETUP_ENV_CACHE_EXCEPTIONS: Record<string, string> = {
  // The job's egress allowlist has no npm registry, so bun install runs
  // offline from the exact-key Bun package download cache.
  'publish-python.yml#publish-python': 'bun-packages',
};

function readYaml<T>(path: string): T {
  return load(readFileSync(path, 'utf8')) as T;
}

const workflows: Array<{ file: string; wf: Workflow }> = readdirSync(WORKFLOWS_DIR)
  .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
  .sort()
  .map((file) => ({ file, wf: readYaml<Workflow>(join(WORKFLOWS_DIR, file)) }));

const actions: Array<{ name: string; steps: Step[] }> = readdirSync(ACTIONS_DIR, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(ACTIONS_DIR, d.name, 'action.yml')))
  .map((d) => ({
    name: d.name,
    steps: readYaml<{ runs: { steps?: Step[] } }>(join(ACTIONS_DIR, d.name, 'action.yml')).runs.steps ?? [],
  }));

const uses = (step: Step, action: string): boolean => (step.uses ?? '').split('@')[0] === action;
const isCacheStep = (step: Step): boolean =>
  /^actions\/cache(\/restore)?$/.test((step.uses ?? '').split('@')[0]);
const truthy = (value: unknown): boolean => value === true || value === 'true';

function permissionsOf(job: Job, wf: Workflow): Record<string, string> | string {
  return job.permissions ?? wf.permissions ?? {};
}

function hasPublishingScope(perms: Record<string, string> | string): boolean {
  if (typeof perms === 'string') return perms === 'write-all';
  return PUBLISHING_SCOPES.some((scope) => perms[scope] === 'write');
}

function secretsOf(job: Job): string[] {
  return [...JSON.stringify(job).matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]);
}

function holdsAppToken(job: Job): boolean {
  return (job.steps ?? []).some((s) => uses(s, 'actions/create-github-app-token'));
}

/** Holds a registry, Pages or App credential (or can push/mint tokens). */
function isPublishing(job: Job, wf: Workflow): boolean {
  return (
    hasPublishingScope(permissionsOf(job, wf)) ||
    holdsAppToken(job) ||
    secretsOf(job).some((s) => !NON_PUBLISHING_SECRETS.has(s))
  );
}

/** Holds any credential beyond the read-only default token. */
function isCredentialHolding(job: Job, wf: Workflow): boolean {
  return isPublishing(job, wf) || secretsOf(job).some((s) => s !== 'GITHUB_TOKEN');
}

function needsOf(job: Job): string[] {
  if (!job.needs) return [];
  return Array.isArray(job.needs) ? job.needs : [job.needs];
}

/** Publishing jobs plus the local jobs they need (which build what they publish). */
function publishingChain(wf: Workflow): Set<string> {
  const chain = new Set<string>();
  const visit = (id: string): void => {
    const job = wf.jobs[id];
    if (!job || job.uses || chain.has(id)) return;
    chain.add(id);
    needsOf(job).forEach(visit);
  };
  for (const [id, job] of Object.entries(wf.jobs)) {
    if (!job.uses && isPublishing(job, wf)) visit(id);
  }
  return chain;
}

type LocalJob = { key: string; file: string; id: string; job: Job; wf: Workflow };
const localJobs: LocalJob[] = workflows.flatMap(({ file, wf }) =>
  Object.entries(wf.jobs ?? {})
    .filter(([, job]) => !job.uses)
    .map(([id, job]) => ({ key: `${file}#${id}`, file, id, job, wf })),
);

const publishingJobs = new Set(
  workflows.flatMap(({ file, wf }) => [...publishingChain(wf)].map((id) => `${file}#${id}`)),
);
const credentialJobs = localJobs.filter(
  ({ key, job, wf }) => publishingJobs.has(key) || isCredentialHolding(job, wf),
);

describe('cache steps (issue #1473)', () => {
  test('no workflow or action caches node_modules', () => {
    const offenders: string[] = [];
    const check = (where: string, steps: Step[]): void => {
      for (const step of steps.filter(isCacheStep)) {
        if (String(step.with?.path ?? '').includes('node_modules')) offenders.push(`${where}: ${step.name}`);
      }
    };
    localJobs.forEach(({ key, job }) => check(key, job.steps ?? []));
    actions.forEach(({ name, steps }) => check(`.github/actions/${name}`, steps));
    expect(offenders).toEqual([]);
  });

  test('no local composite action restores by restore-keys prefix', () => {
    const offenders = actions.flatMap(({ name, steps }) =>
      steps.filter((s) => isCacheStep(s) && s.with?.['restore-keys'] !== undefined).map((s) => `${name}: ${s.name}`),
    );
    expect(offenders).toEqual([]);
  });

  test('setup-env ties every tool cache to its cache input', () => {
    const steps = actions.find((a) => a.name === 'setup-env')?.steps ?? [];
    const find = (action: string): Step | undefined => steps.find((s) => uses(s, action));
    expect(find('oven-sh/setup-bun')?.with?.['no-cache']).toBe("${{ inputs.cache != 'true' }}");
    expect(find('actions/setup-node')?.with?.['package-manager-cache']).toBe(false);
    expect(find('ruby/setup-ruby')?.with?.['bundler-cache']).toBe("${{ inputs.cache == 'true' }}");
    expect(find('astral-sh/setup-uv')?.with?.['enable-cache']).toBe("${{ inputs.cache == 'true' }}");
    const cacheSteps = steps.filter(isCacheStep);
    expect(cacheSteps).toHaveLength(1);
    expect(cacheSteps[0].if).toBe("inputs.cache == 'true' || inputs.cache == 'bun-packages'");
    expect(cacheSteps[0].with?.path).toBe('~/.bun/install/cache');
  });

  test.each([
    ['true', 0],
    ['false', 0],
    ['bun-packages', 0],
    ['yes', 1],
    ['', 1],
  ])('setup-env cache mode %j exits %i', (mode, status) => {
    const result = spawnSync('bash', [VALIDATE_CACHE, mode], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(status);
  });
});

describe('credential-holding jobs (issue #1473)', () => {
  test('the detector finds the publishing and credential jobs', () => {
    for (const key of [
      'publish-python.yml#publish-python',
      'publish-npm.yml#publish',
      'publish-npm.yml#build',
      'publish-gem.yml#build',
      'release-auto-tag.yml#auto-tag',
      'release-version-pr.yml#version-pr',
      'maintenance-renovate-theme-sync-publish.yml#publish',
    ]) {
      expect(publishingJobs.has(key), key).toBe(true);
    }
    expect(publishingJobs.has('quality-ci-main.yml#reporting')).toBe(false);
    expect(credentialJobs.map((j) => j.key)).toContain('quality-ci-main.yml#reporting');
  });

  test('no credential-holding job restores a prefix-matched cache entry', () => {
    const offenders: string[] = [];
    for (const { key, job } of credentialJobs) {
      for (const step of job.steps ?? []) {
        if (isCacheStep(step) && step.with?.['restore-keys'] !== undefined) offenders.push(`${key}: ${step.name}`);
        // setup-ruby restores bundler-cache with a prefix restore key.
        if (uses(step, 'ruby/setup-ruby') && truthy(step.with?.['bundler-cache'])) offenders.push(`${key}: ${step.name}`);
        if (
          uses(step, './.github/actions/setup-env') &&
          !truthy(step.with?.['skip-ruby']) &&
          String(step.with?.cache ?? 'true') === 'true'
        ) {
          offenders.push(`${key}: ${step.name} (setup-env Ruby with bundler-cache)`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test('publishing jobs and the jobs that build for them restore no tool cache', () => {
    const offenders: string[] = [];
    for (const { key, job } of localJobs.filter((j) => publishingJobs.has(j.key))) {
      for (const step of job.steps ?? []) {
        const w = step.with ?? {};
        const flag = (why: string): number => offenders.push(`${key}: ${step.name ?? step.uses} ${why}`);
        if (isCacheStep(step)) flag('uses actions/cache');
        if (uses(step, 'oven-sh/setup-bun') && !truthy(w['no-cache'])) flag('needs no-cache: true');
        if (uses(step, 'actions/setup-node') && (w['package-manager-cache'] !== false || w.cache !== undefined)) {
          flag('needs package-manager-cache: false and no cache input');
        }
        if (uses(step, 'ruby/setup-ruby') && truthy(w['bundler-cache'])) flag('must not enable bundler-cache');
        if (uses(step, 'astral-sh/setup-uv') && !(w['enable-cache'] === false || w['enable-cache'] === 'false')) {
          flag('needs enable-cache: false');
        }
        if (uses(step, './.github/actions/setup-env')) {
          const mode = String(w.cache ?? 'true');
          if (mode !== 'false' && SETUP_ENV_CACHE_EXCEPTIONS[key] !== mode) flag(`has cache: ${mode}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test('every setup-env cache exception is still in use', () => {
    for (const [key, mode] of Object.entries(SETUP_ENV_CACHE_EXCEPTIONS)) {
      const entry = localJobs.find((j) => j.key === key);
      const step = entry?.job.steps?.find((s) => uses(s, './.github/actions/setup-env'));
      expect(String(step?.with?.cache), key).toBe(mode);
    }
  });
});
