import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';

// The v0.44.123 release failed twice after the dependency catch-up:
//  - setup-uv bundles checksums only up to the uv version it shipped with, so
//    `require-checksums` rejected a newer uv. The publish job now passes the
//    archive's SHA-256 itself, and Renovate bumps version and checksum together.
//  - cosign-installer v4 fetches cosign's release public key from
//    raw.githubusercontent.com, which a block-mode egress allowlist must name.

const ROOT = join(__dirname, '..');
const WORKFLOWS = join(ROOT, '.github', 'workflows');

type Step = { uses?: string; with?: Record<string, unknown> };
type Job = { steps?: Step[] };
type Doc = { jobs?: Record<string, Job> };

/**
 * Collects every job of every workflow with the file it is in.
 *
 * @returns One entry per job.
 */
function allJobs(): { file: string; name: string; job: Job }[] {
  return readdirSync(WORKFLOWS)
    .filter((name) => /\.ya?ml$/.test(name))
    .flatMap((file) => {
      const doc = (load(readFileSync(join(WORKFLOWS, file), 'utf8')) ?? {}) as Doc;
      return Object.entries(doc.jobs ?? {}).map(([name, job]) => ({ file, name, job }));
    });
}

/**
 * Finds the steps of a job whose action matches a prefix.
 *
 * @param job - The job to search.
 * @param action - Action name followed by `@`.
 * @returns The matching steps.
 */
function stepsUsing(job: Job, action: string): Step[] {
  return (job.steps ?? []).filter((step) => step.uses?.startsWith(action));
}

/**
 * Reads the egress allowlist of a job's Harden Runner step.
 *
 * @param job - The job to read.
 * @returns The allowed endpoints, or an empty list.
 */
function allowedEndpoints(job: Job): string[] {
  const hardened = stepsUsing(job, 'step-security/harden-runner@');
  return hardened.flatMap((step) =>
    String(step.with?.['allowed-endpoints'] ?? '')
      .split(/\s+/)
      .filter(Boolean)
  );
}

describe('jobs that install cosign can reach the key host', () => {
  const cosignJobs = allJobs().filter(
    ({ job }) => stepsUsing(job, 'sigstore/cosign-installer@').length > 0
  );

  test('the repository has at least one cosign job to check', () => {
    expect(cosignJobs.length).toBeGreaterThan(0);
  });

  test.each(cosignJobs.map(({ file, name, job }) => [`${file}: ${name}`, job] as const))(
    '%s allows raw.githubusercontent.com:443',
    (_label, job) => {
      expect(allowedEndpoints(job)).toContain('raw.githubusercontent.com:443');
    }
  );
});

describe('setup-uv with require-checksums', () => {
  const strict = allJobs().flatMap(({ file, name, job }) =>
    stepsUsing(job, 'astral-sh/setup-uv@')
      .filter((step) => String(step.with?.['require-checksums']) === 'true')
      .map((step) => ({ label: `${file}: ${name}`, step }))
  );

  test('the repository has at least one strict setup-uv step to check', () => {
    expect(strict.length).toBeGreaterThan(0);
  });

  test.each(strict.map(({ label, step }) => [label, step] as const))(
    '%s pins an exact uv version and its archive SHA-256',
    (_label, step) => {
      expect(String(step.with?.['version'])).toMatch(/^\d+\.\d+\.\d+$/);
      expect(String(step.with?.['checksum'])).toMatch(/^[a-f0-9]{64}$/);
    }
  );

  test('Renovate tracks the uv version and checksum pair in publish-python.yml', () => {
    const config = JSON.parse(readFileSync(join(ROOT, 'renovate.json'), 'utf8')) as {
      customManagers?: { matchStrings?: string[]; datasourceTemplate?: string }[];
    };
    const manager = config.customManagers?.find(
      ({ datasourceTemplate }) => datasourceTemplate === 'github-release-attachments'
    );
    expect(manager?.matchStrings).toHaveLength(1);

    const workflow = readFileSync(join(WORKFLOWS, 'publish-python.yml'), 'utf8');
    const match = new RegExp(manager?.matchStrings?.[0] ?? '').exec(workflow);

    expect(match?.groups?.['currentValue']).toMatch(/^\d+\.\d+\.\d+$/);
    expect(match?.groups?.['currentDigest']).toMatch(/^[a-f0-9]{64}$/);
  });
});
