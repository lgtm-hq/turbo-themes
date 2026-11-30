import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';

// Issue #1342: release-publish-pr.yml generates and signs the SBOMs with
// lgtm-ci's reusable-sbom.yml, which since lgtm-ci #770 only uploads them as a
// workflow artifact. reusable-sbom-release-upload.yml attaches them to the
// release. Its upload logic is lgtm-ci's and is tested there; these tests pin
// the caller wiring and the read-back check. That the assets really land on
// a release can only be proven by a real release run.

const ROOT = join(__dirname, '..');
const WORKFLOWS = join(ROOT, '.github/workflows');
const FILE = 'release-publish-pr.yml';
const VERIFY = join(ROOT, 'scripts/ci/verify-sbom-release-assets.sh');
const GENERATOR = 'lgtm-hq/lgtm-ci/.github/workflows/reusable-sbom.yml';
const UPLOADER = 'lgtm-hq/lgtm-ci/.github/workflows/reusable-sbom-release-upload.yml';
// Release tag expression shared by every job of the workflow (#725).
const TAG = "${{ github.event_name == 'workflow_dispatch' && inputs.tag || github.ref_name }}";

type Step = { name?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> };
type Job = {
  needs?: string[];
  uses?: string;
  with?: Record<string, unknown>;
  secrets?: unknown;
  permissions?: Record<string, string>;
  steps?: Step[];
};
type Workflow = { permissions?: Record<string, string>; jobs: Record<string, Job> };

const files = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));
const raw = readFileSync(join(WORKFLOWS, FILE), 'utf8');
const wf = load(raw) as Workflow;
const { sbom } = wf.jobs;
const upload = wf.jobs['sbom-release-upload'];
const verify = wf.jobs['sbom-release-verify'];
const action = (s: Step): string => (s.uses ?? '').split('@')[0];

describe(`${FILE} SBOM release upload (issue #1342)`, () => {
  test('calls the shared uploader once, at the repository lgtm-ci pin', () => {
    const callers = files.filter((f) => readFileSync(join(WORKFLOWS, f), 'utf8').includes(UPLOADER));
    expect(callers).toEqual([FILE]);
    expect(upload.uses?.split('@')[0]).toBe(UPLOADER);
    expect(upload.uses?.split('@')[1]).toBe(sbom.uses?.split('@')[1]);
    expect(raw).toContain(`${UPLOADER}@d9e2ca3a4a7646bf7b4a810567db65a781267ce6 # v0.116.5`);
  });

  test('runs after the release exists and the SBOMs are signed', () => {
    expect(upload.needs).toEqual(['github-release', 'sbom']);
    expect(sbom.needs).toEqual(['github-release']);
    expect(sbom.uses?.split('@')[0]).toBe(GENERATOR);
    expect(sbom.with?.mode).toBe('release-assets');
    expect(sbom.with?.sign).toBe(true);
    expect(sbom.with?.formats).toBe('spdx-json,cyclonedx-json,cyclonedx-xml');
  });

  test('uploads the artifact the sbom job produced, to the exact release tag', () => {
    expect(upload.with?.['artifact-name']).toBe('sbom-release-assets');
    expect(sbom.with?.['artifact-name']).toBe(upload.with?.['artifact-name']);
    // The uploader defaults to github.ref_name, a branch on workflow_dispatch.
    expect(upload.with?.['release-tag']).toBe(TAG);
    expect(sbom.with?.['release-tag']).toBe(TAG);
    expect(raw).toContain(`tag_name: ${TAG}`);
    expect(verify.steps?.at(-1)?.env?.RELEASE_TAG).toBe(TAG);
  });

  test('holds only contents: write, and no secrets', () => {
    expect(wf.permissions).toEqual({ contents: 'read' });
    expect(upload.permissions).toEqual({ contents: 'write' });
    expect(upload).not.toHaveProperty('secrets');
    // The generator stays read-only; only the uploader can write the release.
    expect(sbom.permissions?.contents).toBe('read');
  });

  test('blocks egress to the reusable preset, adds no host and keeps the tooling pin', () => {
    const inputs = upload.with ?? {};
    expect(inputs['egress-policy']).toBe('block');
    expect(inputs['egress-preset']).toBe('github-tooling');
    expect(inputs).not.toHaveProperty('allowed-endpoints');
    expect(inputs).not.toHaveProperty('allowed-endpoints-mode');
    expect(inputs).not.toHaveProperty('runner-image');
    // Unset tooling-ref tracks the workflow pin; setting it is deprecated.
    expect(inputs).not.toHaveProperty('tooling-ref');
    expect(inputs).not.toHaveProperty('tooling-ref-allow-divergence');
  });

  test('installs, builds and checks out nothing of this repository', () => {
    // A reusable-workflow job has no steps of its own and only these inputs.
    expect(upload.steps).toBeUndefined();
    expect(Object.keys(upload.with ?? {}).sort()).toEqual([
      'artifact-name',
      'egress-policy',
      'egress-preset',
      'release-tag',
    ]);
  });
});

describe(`${FILE} SBOM release read-back (issue #1342)`, () => {
  test('reads the release after the upload, read-only and with no new host', () => {
    expect(verify.needs).toEqual(['sbom-release-upload']);
    expect(verify.permissions).toEqual({ contents: 'read' });
    const steps = verify.steps ?? [];
    expect(steps.map(action).filter(Boolean)).toEqual(['step-security/harden-runner', 'actions/checkout']);
    const harden = steps[0];
    expect(harden.with?.['egress-policy']).toBe('block');
    expect(harden.with?.['disable-sudo-and-containers']).toBe(true);
    const hosts = String(harden.with?.['allowed-endpoints']).split(/\s+/).filter(Boolean).sort();
    expect(hosts).toEqual(['api.github.com:443', 'github.com:443']);
    // Both hosts are already allowed for the job that creates the release.
    const releaseHarden = wf.jobs['github-release'].steps?.find((s) => action(s) === 'step-security/harden-runner');
    for (const host of hosts) expect(String(releaseHarden?.with?.['allowed-endpoints'])).toContain(host);
  });

  test('checks out only its script and runs nothing else', () => {
    const steps = verify.steps ?? [];
    const checkout = steps.find((s) => action(s) === 'actions/checkout');
    expect(checkout?.with?.['persist-credentials']).toBe(false);
    expect(String(checkout?.with?.['sparse-checkout']).trim()).toBe('scripts/ci/verify-sbom-release-assets.sh');
    const runs = steps.map((s) => s.run ?? '').filter(Boolean);
    expect(runs).toEqual(['./scripts/ci/verify-sbom-release-assets.sh "$GH_REPO" "$RELEASE_TAG"']);
    expect(statSync(VERIFY).mode & 0o111).not.toBe(0);
  });
});

describe('verify-sbom-release-assets.sh (issue #1342)', { timeout: 30_000 }, () => {
  const NAMES = [
    'sbom.cyclonedx.json',
    'sbom.cyclonedx.json.bundle',
    'sbom.cyclonedx.xml',
    'sbom.cyclonedx.xml.bundle',
    'sbom.spdx.json',
    'sbom.spdx.json.bundle',
  ];
  type Asset = { name: string; state?: string; size?: number };
  const asset = (name: string): Asset => ({ name, state: 'uploaded', size: 100 });
  const release = (assets: Asset[], over: Record<string, unknown> = {}) => ({
    tag_name: 'v1.2.3',
    draft: false,
    assets,
    ...over,
  });

  /** Runs the script with a fake gh that answers only the exact release-by-tag path. */
  const run = (body: unknown, tag = 'v1.2.3', repo = 'lgtm-hq/turbo-themes') => {
    const dir = mkdtempSync(join(tmpdir(), 'sbom-verify-'));
    const fixture = join(dir, 'release.json');
    writeFileSync(fixture, JSON.stringify(body));
    const gh = join(dir, 'gh');
    writeFileSync(
      gh,
      [
        '#!/usr/bin/env bash',
        `if [[ "$1" == api && "$2" == "repos/lgtm-hq/turbo-themes/releases/tags/v1.2.3" && $# -eq 2 ]]; then`,
        `  cat '${fixture}'`,
        'else',
        '  echo "gh: Not Found (HTTP 404)" >&2; exit 1',
        'fi',
      ].join('\n'),
    );
    chmodSync(gh, 0o755);
    return spawnSync('bash', [VERIFY, repo, tag], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
  };

  test('passes when the release has all six SBOM assets', () => {
    const result = run(release([...NAMES.map(asset), asset('turbo-themes.tgz')]));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('carries all 6 SBOM assets');
  });

  test('fails on a release with no assets (every release before #1342)', () => {
    const result = run(release([]));
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/has 0 assets named sbom\.spdx\.json, expected 1/);
  });

  test.each(NAMES)('fails when %s is missing', (missing) => {
    const result = run(release(NAMES.filter((n) => n !== missing).map(asset)));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`assets named ${missing}`);
  });

  test('fails on an asset that is not uploaded or is empty', () => {
    const pending = run(release(NAMES.map((n) => (n === 'sbom.spdx.json' ? { ...asset(n), state: 'open' } : asset(n)))));
    expect(pending.status).toBe(1);
    expect(pending.stderr).toMatch(/sbom\.spdx\.json is in state 'open'/);
    const empty = run(release(NAMES.map((n) => (n.endsWith('.bundle') ? { ...asset(n), size: 0 } : asset(n)))));
    expect(empty.status).toBe(1);
    expect(empty.stderr).toMatch(/\.bundle is empty/);
  });

  test('fails on an unexpected SBOM asset', () => {
    const result = run(release([...NAMES.map(asset), asset('sbom.syft.json')]));
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/unexpected SBOM asset: sbom\.syft\.json/);
  });

  test('fails when the API answers for another tag, or the release is a draft', () => {
    const other = run(release(NAMES.map(asset), { tag_name: 'v1.2.4' }));
    expect(other.status).toBe(1);
    expect(other.stderr).toMatch(/returned tag 'v1\.2\.4', expected 'v1\.2\.3'/);
    const draft = run(release(NAMES.map(asset), { draft: true }));
    expect(draft.status).toBe(1);
    expect(draft.stderr).toMatch(/is a draft/);
  });

  test('fails when no release exists for the tag', () => {
    const result = run(release(NAMES.map(asset)), 'v9.9.9');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/No release found for tag v9\.9\.9/);
  });

  test.each([
    ['a branch', 'main'],
    ['a tag without v', '1.2.3'],
    ['an empty tag', ''],
    ['a path', 'v1.2.3/../x'],
  ])('rejects %s before calling the API', (_label, tag) => {
    const result = run(release(NAMES.map(asset)), tag);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/is not a release tag/);
  });

  test('rejects a malformed repository', () => {
    const result = run(release(NAMES.map(asset)), 'v1.2.3', '../x');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/is not owner\/name/);
  });
});
