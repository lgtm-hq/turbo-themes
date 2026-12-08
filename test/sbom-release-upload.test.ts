import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';
import { allowedEndpoints } from './helpers/ci-cache-safety/steps';
import { render } from './helpers/gha-expression';
import { ROOT } from './helpers/release-version-pr-caller';
// Issue #1342: release-publish-pr.yml generates and signs the SBOMs with
// lgtm-ci's reusable-sbom.yml, which since lgtm-ci #770 only uploads them as a
// workflow artifact; reusable-sbom-release-upload.yml attaches them to the
// release. The uploader is lgtm-ci's and is tested there. These tests pin the
// caller wiring and this repository's checks around it. That the assets land
// on a release and their signatures verify can only be proven by a real run.
// The binding of the upload to the verified files (#1536) is tested in
// sbom-release-binding.test.ts.

const WORKFLOWS = join(ROOT, '.github/workflows');
const SCRIPTS = join(ROOT, 'scripts/ci');
const FILE = 'release-publish-pr.yml';
const RESOLVE = join(SCRIPTS, 'resolve-release-tag.sh');
const CHECK = join(SCRIPTS, 'check-sbom-artifact.sh');
const VERIFY = join(SCRIPTS, 'verify-sbom-release-assets.sh');
const SIGNATURES = join(SCRIPTS, 'verify-sbom-release-signatures.sh');
const CORE = join(SCRIPTS, 'verify-sbom-file-signatures.sh');
const LIB = join(SCRIPTS, 'sbom-release-lib.sh');
const DIGESTS = join(SCRIPTS, 'sbom-expected-digests.sh');
const GENERATOR = 'lgtm-hq/lgtm-ci/.github/workflows/reusable-sbom.yml';
const UPLOADER = 'lgtm-hq/lgtm-ci/.github/workflows/reusable-sbom-release-upload.yml';
const RAW_TAG = "${{ github.event_name == 'workflow_dispatch' && inputs.tag || github.ref_name }}";
const TAG = '${{ needs.resolve-tag.outputs.tag }}';
const MANIFEST = '${{ needs.sbom-artifact-check.outputs.manifest }}';

type Step = {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};
type Job = {
  needs?: string[];
  uses?: string;
  with?: Record<string, unknown>;
  secrets?: unknown;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  steps?: Step[];
};
type Workflow = { permissions?: Record<string, string>; concurrency?: unknown; jobs: Record<string, Job> };

const files = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));
const raw = readFileSync(join(WORKFLOWS, FILE), 'utf8');
const wf = load(raw) as Workflow;
const jobs = wf.jobs;
const action = (s: Step): string => (s.uses ?? '').split('@')[0];
const stepUsing = (job: Job, name: string): Step | undefined => job.steps?.find((s) => action(s) === name);
const runSteps = (job: Job): Step[] => (job.steps ?? []).filter((s) => s.run);
const hosts = (job: Job): string[] => allowedEndpoints(job).sort();
const sparse = (job: Job): string[] =>
  String(stepUsing(job, 'actions/checkout')?.with?.['sparse-checkout'] ?? '')
    .trim()
    .split('\n')
    .sort();
const PIN = (jobs.sbom.uses ?? '').split('@')[1];

describe(`${FILE}: release tag (issue #1342)`, () => {
  test('resolve-tag runs first, read-only, and exposes the validated tag', () => {
    const job = jobs['resolve-tag'];
    expect(job.needs).toBeUndefined();
    expect(job.permissions).toEqual({ contents: 'read' });
    expect(job.outputs).toEqual({ tag: '${{ steps.tag.outputs.tag }}' });
    expect(hosts(job)).toEqual(['api.github.com:443', 'github.com:443']);
    expect(sparse(job)).toEqual(['scripts/ci/resolve-release-tag.sh', 'scripts/ci/sbom-release-lib.sh']);
    const [step] = runSteps(job);
    expect(step.id).toBe('tag');
    expect(step.run).toBe(
      './scripts/ci/resolve-release-tag.sh "$EVENT_NAME" "$REF_TYPE" "$REF_NAME" "$INPUT_TAG" "$REPOSITORY"',
    );
    expect(step.env?.INPUT_TAG).toBe('${{ inputs.tag }}');
  });

  test('every job after resolve-tag needs it and uses only its output', () => {
    for (const id of [
      'github-release',
      'sbom',
      'sbom-signature-precheck',
      'sbom-release-upload',
      'sbom-release-verify',
      'sbom-signature-verify',
    ]) {
      expect(jobs[id].needs, id).toContain('resolve-tag');
    }
    expect(stepUsing(jobs['github-release'], 'softprops/action-gh-release')?.with?.tag_name).toBe(TAG);
    expect(jobs.sbom.with?.['release-tag']).toBe(TAG);
    expect(jobs['sbom-release-upload'].with?.['release-tag']).toBe(TAG);
    expect(runSteps(jobs['sbom-release-verify'])[0].env?.RELEASE_TAG).toBe(TAG);
    expect(runSteps(jobs['sbom-signature-verify'])[0].env?.RELEASE_TAG).toBe(TAG);
    // The raw event value appears only where no job output is available.
    expect(raw.split(RAW_TAG).length - 1).toBe(1);
    expect(raw).toContain(`group: release-publish-${RAW_TAG}`);
    expect(raw.match(/inputs\.tag/g)).toHaveLength(2);
  });

  test('no run block interpolates an expression', () => {
    for (const [id, job] of Object.entries(jobs)) {
      for (const step of runSteps(job)) expect(step.run, `${id}: ${step.name}`).not.toContain('${{');
    }
  });

  test('runs for one tag queue together, other tags do not wait', () => {
    expect(wf.concurrency).toEqual({ group: `release-publish-${RAW_TAG}`, 'cancel-in-progress': false });
  });
});

describe(`${FILE}: SBOM upload (issue #1342)`, () => {
  const upload = jobs['sbom-release-upload'];
  const check = jobs['sbom-artifact-check'];

  test('calls the shared uploader once, at the repository lgtm-ci pin', () => {
    const callers = files.filter((f) => readFileSync(join(WORKFLOWS, f), 'utf8').includes(UPLOADER));
    expect(callers).toEqual([FILE]);
    expect(upload.uses).toBe(`${UPLOADER}@${PIN}`);
  });

  test('uploads only after the release exists and the artifact passed both checks', () => {
    expect(upload.needs).toEqual([
      'resolve-tag',
      'github-release',
      'sbom',
      'sbom-artifact-check',
      'sbom-signature-precheck',
    ]);
    expect(check.needs).toEqual(['sbom']);
    expect(jobs['sbom-signature-precheck'].needs).toEqual(['resolve-tag', 'sbom', 'sbom-artifact-check']);
    expect(jobs.sbom.uses?.split('@')[0]).toBe(GENERATOR);
    expect(jobs.sbom.with?.mode).toBe('release-assets');
    expect(jobs.sbom.with?.sign).toBe(true);
    expect(jobs.sbom.with?.formats).toBe('spdx-json,cyclonedx-json,cyclonedx-xml');
  });

  test('the read-only checks run before any job with contents: write', () => {
    // SBOM generation checks out the tag and needs no release (lgtm-ci
    // validate-sbom-mode.sh at the pin only requires a release-tag value).
    expect(jobs.sbom.needs).toEqual(['resolve-tag']);
    expect(jobs['github-release'].needs).toEqual(['resolve-tag', 'sbom-artifact-check', 'sbom-signature-precheck']);
    // Every job a writer waits on (directly or not) is read-only.
    const before = (id: string): string[] =>
      (jobs[id].needs ?? []).flatMap((n) => [n, ...before(n)]).filter((n, i, all) => all.indexOf(n) === i);
    for (const writer of ['github-release', 'sbom-release-upload']) {
      for (const dep of before(writer).filter((d) => d !== 'github-release')) {
        expect(jobs[dep].permissions?.contents, `${writer} <- ${dep}`).toBe('read');
      }
    }
    expect(before('github-release').sort()).toEqual([
      'resolve-tag',
      'sbom',
      'sbom-artifact-check',
      'sbom-signature-precheck',
    ]);
  });

  test('the upload job holds only contents: write and no secrets', () => {
    expect(wf.permissions).toEqual({ contents: 'read' });
    expect(upload.permissions).toEqual({ contents: 'write' });
    expect(upload).not.toHaveProperty('secrets');
    expect(jobs.sbom.permissions?.contents).toBe('read');
    const writers = Object.entries(jobs)
      .filter(([, j]) => j.permissions?.contents === 'write')
      .map(([id]) => id)
      .sort();
    expect(writers).toEqual(['github-release', 'sbom-release-upload']);
  });

  test('the upload job blocks egress to the reusable preset and runs nothing of this repository', () => {
    expect(upload.steps).toBeUndefined();
    expect(upload.with?.['egress-policy']).toBe('block');
    expect(upload.with?.['egress-preset']).toBe('github-tooling');
    expect(Object.keys(upload.with ?? {}).sort()).toEqual([
      'artifact-id',
      'artifact-name',
      'egress-policy',
      'egress-preset',
      'expected-digests',
      'release-tag',
      'require-expected-digests',
    ]);
  });

  test('the artifact check is read-only, needs only github.com and outputs the digests', () => {
    expect(check.permissions).toEqual({ contents: 'read' });
    expect(hosts(check)).toEqual(['github.com:443']);
    expect(sparse(check)).toEqual(['scripts/ci/check-sbom-artifact.sh', 'scripts/ci/sbom-release-lib.sh']);
    expect(check.outputs).toEqual({ manifest: '${{ steps.check.outputs.manifest }}' });
    expect(runSteps(check).map((s) => s.run)).toEqual(['./scripts/ci/check-sbom-artifact.sh "$ARTIFACT_DIR"']);
  });
});

describe(`${FILE}: read-back and signatures (issue #1342)`, () => {
  const readBack = jobs['sbom-release-verify'];
  const sig = jobs['sbom-signature-verify'];
  const pre = jobs['sbom-signature-precheck'];
  const signerEnv = {
    SIGNER_IDENTITY: `https://github.com/${GENERATOR}@${PIN}`,
    WORKFLOW_REF: '${{ github.ref }}',
    WORKFLOW_SHA: '${{ github.sha }}',
    WORKFLOW_TRIGGER: '${{ github.event_name }}',
    RUN_ID: '${{ github.run_id }}',
    SBOM_MANIFEST: MANIFEST,
  };

  // raw.githubusercontent.com: cosign-installer v4 fetches cosign's release
  // public key from the cosign repository at the pinned tag.
  test('the pre-upload signature check is read-only and allows exactly four hosts', () => {
    expect(pre.permissions).toEqual({ contents: 'read' });
    expect(hosts(pre)).toEqual([
      'github.com:443',
      'raw.githubusercontent.com:443',
      'release-assets.githubusercontent.com:443',
      'tuf-repo-cdn.sigstore.dev:443',
    ]);
    const harden = stepUsing(pre, 'step-security/harden-runner');
    expect(harden?.with?.['egress-policy']).toBe('block');
    expect(harden?.with?.['disable-sudo-and-containers']).toBe(true);
    expect(sparse(pre)).toEqual([
      'scripts/ci/check-sbom-artifact.sh',
      'scripts/ci/sbom-expected-digests.sh',
      'scripts/ci/sbom-release-lib.sh',
      'scripts/ci/verify-sbom-file-signatures.sh',
    ]);
    const actions = (pre.steps ?? []).map(action).filter(Boolean);
    expect(actions).toEqual([
      'step-security/harden-runner',
      'actions/checkout',
      'actions/download-artifact',
      'sigstore/cosign-installer',
    ]);
    const installer = stepUsing(pre, 'sigstore/cosign-installer');
    expect(installer?.uses).toMatch(/^sigstore\/cosign-installer@[0-9a-f]{40}$/);
    expect(Object.keys(installer?.with ?? {})).toEqual(['cosign-release']);
    expect(installer?.with?.['cosign-release']).toMatch(/^v\d+\.\d+\.\d+$/);
  });

  test('the pre-upload check verifies the artifact with the same pinning and run binding', () => {
    const [step] = runSteps(pre);
    expect(step.run).toBe('./scripts/ci/verify-sbom-file-signatures.sh "$GH_REPO" "$ARTIFACT_DIR" "$SBOM_MANIFEST"');
    expect(step.env).toMatchObject(signerEnv);
    expect(step.env?.ARTIFACT_DIR).toBe(stepUsing(pre, 'actions/download-artifact')?.with?.path);
    const post = runSteps(sig)[0].env ?? {};
    for (const key of Object.keys(signerEnv)) expect(step.env?.[key], key).toBe(post[key]);
  });

  test('the read-back is read-only, after the upload, with no new host', () => {
    expect(readBack.needs).toEqual(['resolve-tag', 'sbom-artifact-check', 'sbom-release-upload']);
    expect(readBack.permissions).toEqual({ contents: 'read' });
    expect(hosts(readBack)).toEqual(['api.github.com:443', 'github.com:443']);
    for (const host of hosts(readBack)) expect(hosts(jobs['github-release'])).toContain(host);
    expect(runSteps(readBack)[0].env?.SBOM_MANIFEST).toBe(MANIFEST);
  });

  test('the signature job is read-only and allows exactly five hosts', () => {
    expect(sig.needs).toEqual(['resolve-tag', 'sbom-artifact-check', 'sbom-release-verify']);
    expect(sig.permissions).toEqual({ contents: 'read' });
    expect(hosts(sig)).toEqual([
      'api.github.com:443',
      'github.com:443',
      'raw.githubusercontent.com:443',
      'release-assets.githubusercontent.com:443',
      'tuf-repo-cdn.sigstore.dev:443',
    ]);
    const harden = stepUsing(sig, 'step-security/harden-runner');
    expect(harden?.with?.['egress-policy']).toBe('block');
    expect(harden?.with?.['disable-sudo-and-containers']).toBe(true);
    expect(sparse(sig)).toEqual([
      'scripts/ci/check-sbom-artifact.sh',
      'scripts/ci/sbom-release-lib.sh',
      'scripts/ci/verify-sbom-file-signatures.sh',
      'scripts/ci/verify-sbom-release-signatures.sh',
    ]);
  });

  test('cosign comes from the pinned installer, its bootstrap release only', () => {
    const installer = stepUsing(sig, 'sigstore/cosign-installer');
    expect(installer?.uses).toMatch(/^sigstore\/cosign-installer@[0-9a-f]{40}$/);
    expect(Object.keys(installer?.with ?? {})).toEqual(['cosign-release']);
    expect(installer?.with?.['cosign-release']).toMatch(/^v\d+\.\d+\.\d+$/);
    const actions = (sig.steps ?? []).map(action).filter(Boolean);
    expect(actions).toEqual(['step-security/harden-runner', 'actions/checkout', 'sigstore/cosign-installer']);
  });

  test('signatures are pinned to the signer at the lgtm-ci pin and to this run', () => {
    const [step] = runSteps(sig);
    expect(step.run).toBe('./scripts/ci/verify-sbom-release-signatures.sh "$GH_REPO" "$RELEASE_TAG" "$SBOM_MANIFEST"');
    for (const runId of ['4242', '4243']) {
      const context = {
        github: {
          ref: 'refs/tags/v1.2.3',
          sha: 'b'.repeat(40),
          event_name: 'push',
          run_id: runId,
        },
        needs: { 'sbom-artifact-check': { outputs: { manifest: 'checked-files' } } },
      };
      const actual = Object.fromEntries(
        Object.keys(signerEnv).map((key) => [key, render(step.env?.[key] ?? '', context)]),
      );
      expect(actual).toEqual({
        SIGNER_IDENTITY: `https://github.com/${GENERATOR}@${PIN}`,
        WORKFLOW_REF: 'refs/tags/v1.2.3',
        WORKFLOW_SHA: 'b'.repeat(40),
        WORKFLOW_TRIGGER: 'push',
        RUN_ID: runId,
        SBOM_MANIFEST: 'checked-files',
      });
    }
  });

  test('the release body documents the same pinned identity', () => {
    const body = String(stepUsing(jobs['github-release'], 'softprops/action-gh-release')?.with?.body);
    expect(body).toContain(`--certificate-identity 'https://github.com/${GENERATOR}@${PIN}'`);
    expect(body).not.toContain('identity-regexp');
    expect(body).toContain('--certificate-oidc-issuer https://token.actions.githubusercontent.com');
    expect(body).toContain('--certificate-github-workflow-repository ${{ github.repository }}');
    expect(body).toContain('--certificate-github-workflow-ref ${{ github.ref }}');
    expect(body).toContain('--certificate-github-workflow-sha ${{ github.sha }}');
    expect(body).toContain('does not prove');
  });

  test('every new script is executable', () => {
    for (const script of [RESOLVE, CHECK, VERIFY, SIGNATURES, CORE, LIB, DIGESTS]) {
      expect(statSync(script).mode & 0o111, script).not.toBe(0);
    }
  });
});
