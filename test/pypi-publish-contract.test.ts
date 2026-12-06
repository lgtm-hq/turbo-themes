import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';
import { allowedEndpoints } from './helpers/ci-cache-safety/steps';
import { ROOT } from './helpers/release-version-pr-caller';

// Issue #1347: the PyPI release is built by a job with no publishing identity
// and no cache, and uploaded by a job that only verifies and uploads that
// job's artifact.
const repo = { workflows: { 'publish-python.yml': readFileSync(join(ROOT, '.github/workflows/publish-python.yml'), 'utf8') } };
type Step = { uses?: string; if?: string; with?: Record<string, unknown> };
describe('PyPI build/publish split (issue #1347)', () => {
  type SplitStep = Step & { name?: string; run?: string; env?: Record<string, string> };
  type SplitJob = {
    needs?: string | string[];
    permissions?: Record<string, string>;
    environment?: unknown;
    outputs?: Record<string, string>;
    steps: SplitStep[];
  };
  const wf = load(repo.workflows['publish-python.yml']) as { jobs: Record<string, SplitJob> };
  const build = wf.jobs.build;
  const publish = wf.jobs.publish;
  const action = (s: Step): string => (s.uses ?? '').split('@')[0];
  const stepUsing = (job: SplitJob, name: string): SplitStep | undefined => job.steps.find((s) => action(s) === name);
  const stepRunning = (job: SplitJob, script: string): SplitStep | undefined =>
    job.steps.find((s) => (s.run ?? '').includes(script));
  const runScripts = (job: SplitJob): string[] =>
    job.steps.flatMap((s) => [...(s.run ?? '').matchAll(/\.\/scripts\/[\w./-]+/g)].map((m) => m[0]));

  test('every script either job runs is executable', () => {
    for (const script of [...runScripts(build), ...runScripts(publish)]) {
      expect(statSync(join(ROOT, script)).mode & 0o111, script).not.toBe(0);
    }
  });

  test('the build job holds no id-token, registry credential, secret or environment', () => {
    expect(build.permissions).toEqual({ contents: 'read' });
    expect(build.environment).toBeUndefined();
    const text = JSON.stringify(build);
    expect(text).not.toMatch(/secrets\.|id-token|UV_PUBLISH|PYPI_|TWINE/i);
    expect(text).not.toMatch(/uv publish|publish-python\.sh/);
  });

  test('the build job restores no cache and its install reaches the npm registry', () => {
    expect(stepUsing(build, './.github/actions/setup-env')?.with?.cache).toBe('false');
    expect(allowedEndpoints(build)).toContain('registry.npmjs.org:443');
    expect(allowedEndpoints(build)).not.toContain('upload.pypi.org:443');
  });

  test('the publish job holds the identity and needs the build job', () => {
    expect(publish.permissions).toEqual({ contents: 'read', 'id-token': 'write' });
    expect(publish.needs).toEqual(['build']);
  });

  test('only the job holding the PyPI identity runs in the protected pypi environment', () => {
    for (const [id, job] of Object.entries(wf.jobs)) {
      const holdsIdentity = job.permissions?.['id-token'] === 'write';
      expect(holdsIdentity, id).toBe(id === 'publish');
      expect(job.environment, id).toBe(holdsIdentity ? 'pypi' : undefined);
    }
  });

  test('the publish job installs, builds and runs no package code', () => {
    const allowedActions = [
      'step-security/harden-runner',
      'actions/checkout',
      'actions/download-artifact',
      'astral-sh/setup-uv',
    ];
    for (const s of publish.steps) {
      if (s.uses) expect(allowedActions, s.name).toContain(action(s));
    }
    expect(runScripts(publish).sort()).toEqual([
      './scripts/ci/publish-python.sh',
      './scripts/ci/python-release-version.sh',
      './scripts/ci/verify-python-dist.sh',
    ]);
    const runs = publish.steps.map((s) => s.run ?? '').join('\n');
    expect(runs).not.toMatch(/\b(bun|bunx|npm|npx|yarn|pnpm|pip|make|rake|bundle|gem)\b/);
    expect(runs).not.toMatch(/\buv (sync|build|pip|run|tool|add|install)\b|python3? -m/);

    const checkout = stepUsing(publish, 'actions/checkout');
    expect(checkout?.with?.['persist-credentials']).toBe(false);
    expect(String(checkout?.with?.['sparse-checkout']).trim().split('\n').sort()).toEqual([
      'scripts/ci/publish-python.sh',
      'scripts/ci/python-dist-lib.sh',
      'scripts/ci/python-release-version.sh',
      'scripts/ci/verify-python-dist.sh',
      'scripts/utils/utils.sh',
    ]);
    const uv = stepUsing(publish, 'astral-sh/setup-uv');
    expect(uv?.with?.['enable-cache']).toBe(false);
    expect(uv?.with?.['require-checksums']).toBe(true);
    expect(String(uv?.with?.version)).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test('the publish job verifies the artifact before it installs uv or uploads', () => {
    const steps = publish.steps;
    const download = steps.indexOf(stepUsing(publish, 'actions/download-artifact') as SplitStep);
    const verify = steps.indexOf(stepRunning(publish, 'verify-python-dist.sh') as SplitStep);
    const uv = steps.indexOf(stepUsing(publish, 'astral-sh/setup-uv') as SplitStep);
    const upload = steps.indexOf(stepRunning(publish, 'publish-python.sh') as SplitStep);
    expect(download).toBeGreaterThan(-1);
    expect(verify).toBeGreaterThan(download);
    expect(uv).toBeGreaterThan(verify);
    expect(upload).toBeGreaterThan(uv);
    expect(upload).toBe(steps.length - 1);
  });

  test('both jobs block egress, and the publish job has no package registry to install from', () => {
    const hosts = allowedEndpoints(publish);
    expect(hosts).toContain('upload.pypi.org:443');
    for (const host of ['registry.npmjs.org:443', 'npmjs.org:443', 'bun.sh:443', 'files.pythonhosted.org:443']) {
      expect(hosts).not.toContain(host);
    }
    for (const job of [build, publish]) {
      const harden = stepUsing(job, 'step-security/harden-runner');
      expect(harden?.with?.['egress-policy']).toBe('block');
      expect(harden?.with?.['disable-sudo-and-containers']).toBe(true);
    }
  });

  test('the jobs are linked by needs, the artifact name and the checksum digest', () => {
    const uploadArtifact = stepUsing(build, 'actions/upload-artifact');
    const downloadArtifact = stepUsing(publish, 'actions/download-artifact');
    expect(uploadArtifact?.with?.name).toBe('python-dist-${{ steps.seal.outputs.version }}');
    expect(uploadArtifact?.with?.path).toBe('${{ runner.temp }}/python-release/');
    expect(stepRunning(build, 'seal-python-dist.sh')?.env?.OUT_DIR).toBe('${{ runner.temp }}/python-release');
    expect(downloadArtifact?.with?.name).toBe('python-dist-${{ steps.release.outputs.version }}');
    expect(build.outputs?.['sums-sha256']).toBe('${{ steps.seal.outputs.sums-sha256 }}');
    const verify = stepRunning(publish, 'verify-python-dist.sh');
    expect(verify?.env?.SUMS_SHA256).toBe('${{ needs.build.outputs.sums-sha256 }}');
    // The expected version comes from this run's tag, not from the build job.
    expect(verify?.env?.VERSION).toBe('${{ steps.release.outputs.version }}');
  });
});
