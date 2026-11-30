import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';

// Issue #1342: release-publish-pr.yml generates and signs the SBOMs with
// lgtm-ci's reusable-sbom.yml, which since lgtm-ci #770 only uploads them as a
// workflow artifact; reusable-sbom-release-upload.yml attaches them to the
// release. The uploader is lgtm-ci's and is tested there. These tests pin the
// caller wiring and this repository's checks around it. That the assets land
// on a release and their signatures verify can only be proven by a real run.

const ROOT = join(__dirname, '..');
const WORKFLOWS = join(ROOT, '.github/workflows');
const FILE = 'release-publish-pr.yml';
const SCRIPTS = join(ROOT, 'scripts/ci');
const RESOLVE = join(SCRIPTS, 'resolve-release-tag.sh');
const CHECK = join(SCRIPTS, 'check-sbom-artifact.sh');
const VERIFY = join(SCRIPTS, 'verify-sbom-release-assets.sh');
const SIGNATURES = join(SCRIPTS, 'verify-sbom-release-signatures.sh');
const CORE = join(SCRIPTS, 'verify-sbom-file-signatures.sh');
const LIB = join(SCRIPTS, 'sbom-release-lib.sh');
const GENERATOR = 'lgtm-hq/lgtm-ci/.github/workflows/reusable-sbom.yml';
const UPLOADER = 'lgtm-hq/lgtm-ci/.github/workflows/reusable-sbom-release-upload.yml';
const RAW_TAG = "${{ github.event_name == 'workflow_dispatch' && inputs.tag || github.ref_name }}";
const TAG = '${{ needs.resolve-tag.outputs.tag }}';
const MANIFEST = '${{ needs.sbom-artifact-check.outputs.manifest }}';
const NAMES = [
  'sbom.cyclonedx.json',
  'sbom.cyclonedx.json.bundle',
  'sbom.cyclonedx.xml',
  'sbom.cyclonedx.xml.bundle',
  'sbom.spdx.json',
  'sbom.spdx.json.bundle',
];
const SIGNED = ['sbom.cyclonedx.json', 'sbom.cyclonedx.xml', 'sbom.spdx.json'];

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
const hosts = (job: Job): string[] =>
  String(stepUsing(job, 'step-security/harden-runner')?.with?.['allowed-endpoints'] ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .sort();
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
    expect(raw).toContain(`${UPLOADER}@d9e2ca3a4a7646bf7b4a810567db65a781267ce6 # v0.116.5`);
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
    expect(jobs['sbom-signature-precheck'].needs).toEqual(['resolve-tag', 'sbom-artifact-check']);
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

  test('the generator, the checks and the uploader name the same artifact', () => {
    expect(jobs.sbom.with?.['artifact-name']).toBe('sbom-release-assets');
    expect(stepUsing(check, 'actions/download-artifact')?.with?.name).toBe('sbom-release-assets');
    expect(stepUsing(jobs['sbom-signature-precheck'], 'actions/download-artifact')?.with?.name).toBe(
      'sbom-release-assets',
    );
    expect(upload.with?.['artifact-name']).toBe('sbom-release-assets');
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
    expect(upload.with).toEqual({
      'artifact-name': 'sbom-release-assets',
      'release-tag': TAG,
      'egress-policy': 'block',
      'egress-preset': 'github-tooling',
    });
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

  test('the pre-upload signature check is read-only and allows exactly three hosts', () => {
    expect(pre.permissions).toEqual({ contents: 'read' });
    expect(hosts(pre)).toEqual([
      'github.com:443',
      'release-assets.githubusercontent.com:443',
      'tuf-repo-cdn.sigstore.dev:443',
    ]);
    const harden = stepUsing(pre, 'step-security/harden-runner');
    expect(harden?.with?.['egress-policy']).toBe('block');
    expect(harden?.with?.['disable-sudo-and-containers']).toBe(true);
    expect(sparse(pre)).toEqual([
      'scripts/ci/check-sbom-artifact.sh',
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
    expect(stepUsing(pre, 'sigstore/cosign-installer')?.with).toEqual({ 'cosign-release': 'v3.1.4' });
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

  test('the signature job is read-only and allows exactly four hosts', () => {
    expect(sig.needs).toEqual(['resolve-tag', 'sbom-artifact-check', 'sbom-release-verify']);
    expect(sig.permissions).toEqual({ contents: 'read' });
    expect(hosts(sig)).toEqual([
      'api.github.com:443',
      'github.com:443',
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
    expect(installer?.uses).toBe('sigstore/cosign-installer@756fe2d284c7292c4e9b62c8a28f1e5629c59532');
    expect(raw).toContain('sigstore/cosign-installer@756fe2d284c7292c4e9b62c8a28f1e5629c59532 # v4.1.3');
    expect(installer?.with).toEqual({ 'cosign-release': 'v3.1.4' });
    const actions = (sig.steps ?? []).map(action).filter(Boolean);
    expect(actions).toEqual(['step-security/harden-runner', 'actions/checkout', 'sigstore/cosign-installer']);
  });

  test('signatures are pinned to the signer at the lgtm-ci pin and to this run', () => {
    const [step] = runSteps(sig);
    expect(step.run).toBe('./scripts/ci/verify-sbom-release-signatures.sh "$GH_REPO" "$RELEASE_TAG" "$SBOM_MANIFEST"');
    expect(step.env).toMatchObject(signerEnv);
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
    for (const script of [RESOLVE, CHECK, VERIFY, SIGNATURES, CORE, LIB]) {
      expect(statSync(script).mode & 0o111, script).not.toBe(0);
    }
  });
});

// ---------------------------------------------------------------------------
// Script behaviour, with fake gh and cosign on PATH.

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const tmp = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix));
const fakeBin = (scripts: Record<string, string>): string => {
  const dir = tmp('sbom-bin-');
  for (const [name, body] of Object.entries(scripts)) {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
};
const runScript = (script: string, args: string[], env: Record<string, string> = {}, bin?: string) =>
  spawnSync('bash', [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_OUTPUT: '', ...env, PATH: bin ? `${bin}:${process.env.PATH}` : process.env.PATH },
  });

describe('resolve-release-tag.sh (issue #1342)', { timeout: 30_000 }, () => {
  // Answers only for the existing tag v1.2.3; anything else is a 404.
  const gh = fakeBin({
    gh: [
      'if [[ "$1" == api && "$2" == "repos/lgtm-hq/turbo-themes/git/ref/tags/v1.2.3" ]]; then',
      '  echo refs/tags/v1.2.3',
      'elif [[ "$1" == api && "$2" == "repos/lgtm-hq/turbo-themes/git/ref/tags/v1.2.5" ]]; then',
      '  echo refs/tags/v1.2.50',
      'else',
      '  echo "gh: Not Found (HTTP 404)" >&2; exit 1',
      'fi',
    ].join('\n'),
  });
  const resolve = (event: string, refType: string, refName: string, input: string, env = {}) =>
    runScript(RESOLVE, [event, refType, refName, input, 'lgtm-hq/turbo-themes'], env, gh);

  test('a pushed existing tag resolves and is written to the step output', () => {
    const out = join(tmp('sbom-out-'), 'out');
    writeFileSync(out, '');
    const result = resolve('push', 'tag', 'v1.2.3', '', { GITHUB_OUTPUT: out });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('v1.2.3');
    expect(readFileSync(out, 'utf8')).toBe('tag=v1.2.3\n');
  });

  test('a dispatched existing tag resolves from the input, not the branch', () => {
    const result = resolve('workflow_dispatch', 'branch', 'main', 'v1.2.3');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('v1.2.3');
  });

  test('a missing dispatch input fails', () => {
    const result = resolve('workflow_dispatch', 'branch', 'main', '');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/needs the tag input/);
  });

  test('a tag that does not exist fails instead of being created', () => {
    const result = resolve('workflow_dispatch', 'branch', 'main', 'v1.2.4');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Tag v1\.2\.4 does not exist/);
  });

  test('an API answer for another ref fails', () => {
    const result = resolve('workflow_dispatch', 'branch', 'main', 'v1.2.5');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/returned refs\/tags\/v1\.2\.50 for tag v1\.2\.5/);
  });

  test('a push of a branch fails', () => {
    expect(resolve('push', 'branch', 'main', '').status).toBe(1);
  });

  test.each([
    ['malformed', 'v1.2'],
    ['prerelease suffix', 'v1.2.3-rc.1'],
    ['leading zero', 'v01.2.3'],
    ['no v', '1.2.3'],
    ['branch name', 'main'],
    ['leading dash', '-v1.2.3'],
    ['option-like', '--help'],
    ['whitespace', 'v1.2.3 '],
    ['newline', 'v1.2.3\nv1.2.4'],
    ['path', 'v1.2.3/../x'],
  ])('a %s tag fails before any API call', (_label, tag) => {
    const result = resolve('workflow_dispatch', 'branch', 'main', tag);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/not a vX\.Y\.Z tag/);
    expect(result.stderr).not.toMatch(/does not exist/);
  });

  test('shell metacharacters in the tag are never executed', () => {
    const dir = tmp('sbom-meta-');
    const marker = join(dir, 'pwned');
    for (const tag of [`v1.2.3$(touch ${marker})`, `v1.2.3\`touch ${marker}\``, `v1.2.3; touch ${marker}`]) {
      const result = resolve('workflow_dispatch', 'branch', 'main', tag);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/not a vX\.Y\.Z tag/);
    }
    expect(existsSync(marker)).toBe(false);
  });
});

/** A directory with the six expected files; returns it and its manifest. */
const makeAssets = (overrides: Record<string, string> = {}): { dir: string; manifest: string } => {
  const dir = tmp('sbom-assets-');
  const pairs: string[] = [];
  for (const name of NAMES) {
    const content = overrides[name] ?? `content of ${name}\n`;
    writeFileSync(join(dir, name), content);
    pairs.push(`${name}=${sha256(content)}`);
  }
  return { dir, manifest: pairs.join(' ') };
};

describe('check-sbom-artifact.sh (issue #1342)', { timeout: 30_000 }, () => {
  test('exactly the six files pass and print their sha256 manifest', () => {
    const { dir, manifest } = makeAssets();
    const out = join(tmp('sbom-out-'), 'out');
    writeFileSync(out, '');
    const result = runScript(CHECK, [dir], { GITHUB_OUTPUT: out });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(manifest);
    expect(readFileSync(out, 'utf8')).toBe(`manifest=${manifest}\n`);
  });

  test.each([
    ['an extra file', (d: string) => writeFileSync(join(d, 'turbo-themes.tgz'), 'x')],
    ['a hidden file', (d: string) => writeFileSync(join(d, '.sbom.spdx.json'), 'x')],
    ['an unusual name', (d: string) => writeFileSync(join(d, 'sbom.spdx.json\nx'), 'x')],
    ['a nested path', (d: string) => mkdirSync(join(d, 'nested'))],
  ])('%s fails', (_label, mutate) => {
    const { dir } = makeAssets();
    mutate(dir);
    const result = runScript(CHECK, [dir]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/Unexpected entry/);
  });

  test('a symlink fails, even to a valid file', () => {
    const { dir } = makeAssets();
    const elsewhere = join(tmp('sbom-elsewhere-'), 'x');
    writeFileSync(elsewhere, 'x');
    const target = join(dir, 'sbom.spdx.json');
    spawnSync('rm', [target]);
    symlinkSync(elsewhere, target);
    const result = runScript(CHECK, [dir]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/sbom\.spdx\.json is a symlink/);
  });

  test('a directory with an expected name fails', () => {
    const { dir } = makeAssets();
    spawnSync('rm', [join(dir, 'sbom.spdx.json.bundle')]);
    mkdirSync(join(dir, 'sbom.spdx.json.bundle'));
    const result = runScript(CHECK, [dir]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/not a regular file/);
  });

  test('a missing file fails', () => {
    const { dir } = makeAssets();
    spawnSync('rm', [join(dir, 'sbom.cyclonedx.xml.bundle')]);
    const result = runScript(CHECK, [dir]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/sbom\.cyclonedx\.xml\.bundle is missing/);
  });

  test('an empty or oversized file fails', () => {
    const empty = makeAssets({ 'sbom.spdx.json': '' });
    expect(runScript(CHECK, [empty.dir]).stderr).toMatch(/sbom\.spdx\.json has 0 bytes/);
    const big = makeAssets();
    truncateSync(join(big.dir, 'sbom.cyclonedx.json'), 64 * 1024 * 1024 + 1);
    const result = runScript(CHECK, [big.dir]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/sbom\.cyclonedx\.json has 67108865 bytes/);
  });

  test('a missing directory fails', () => {
    expect(runScript(CHECK, [join(tmp('sbom-none-'), 'absent')]).status).toBe(1);
  });
});

describe('verify-sbom-release-assets.sh (issue #1342)', { timeout: 30_000 }, () => {
  type Asset = { name: string; state?: string; size?: number; digest?: string };
  const { manifest } = makeAssets();
  const digestOf = (name: string): string => `sha256:${sha256(`content of ${name}\n`)}`;
  const asset = (name: string): Asset => ({ name, state: 'uploaded', size: 100, digest: digestOf(name) });
  const release = (assets: Asset[], over: Record<string, unknown> = {}) => ({
    tag_name: 'v1.2.3',
    draft: false,
    assets,
    ...over,
  });

  /** Runs the script with a fake gh that answers only the exact release-by-tag path. */
  const run = (body: unknown, tag = 'v1.2.3', repo = 'lgtm-hq/turbo-themes', m = manifest) => {
    const dir = tmp('sbom-verify-');
    const fixture = join(dir, 'release.json');
    writeFileSync(fixture, JSON.stringify(body));
    const gh = fakeBin({
      gh: [
        `if [[ "$1" == api && "$2" == "repos/lgtm-hq/turbo-themes/releases/tags/v1.2.3" && $# -eq 2 ]]; then`,
        `  cat '${fixture}'`,
        'else',
        '  echo "gh: Not Found (HTTP 404)" >&2; exit 1',
        'fi',
      ].join('\n'),
    });
    return runScript(VERIFY, [repo, tag, m], {}, gh);
  };

  test('passes when the release has exactly the six assets of this run', () => {
    const result = run(release(NAMES.map(asset)));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('exactly the 6 SBOM files of this run');
  });

  test('fails on a release with no assets (every release since v0.42.6)', () => {
    const result = run(release([]));
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/has 0 assets, expected 6/);
  });

  test.each(NAMES)('fails when %s is missing', (missing) => {
    const result = run(release(NAMES.filter((n) => n !== missing).map(asset)));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`assets named ${missing}`);
  });

  test('fails on any other asset, SBOM-like or not', () => {
    for (const extra of ['turbo-themes.tgz', 'sbom.syft.json']) {
      const result = run(release([...NAMES.map(asset), asset(extra)]));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`unexpected asset: ${extra}`);
    }
  });

  test('fails on a duplicate name', () => {
    const result = run(release([...NAMES.map(asset), asset('sbom.spdx.json')].slice(1)));
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/has 2 assets named sbom\.spdx\.json/);
  });

  test('fails when an asset differs from the checked artifact', () => {
    const result = run(
      release(NAMES.map((n) => (n === 'sbom.spdx.json.bundle' ? { ...asset(n), digest: `sha256:${'0'.repeat(64)}` } : asset(n)))),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/sbom\.spdx\.json\.bundle has digest 'sha256:0+', this run's artifact has/);
  });

  test('fails on an asset that is not uploaded or is empty', () => {
    const pending = run(release(NAMES.map((n) => (n === 'sbom.spdx.json' ? { ...asset(n), state: 'open' } : asset(n)))));
    expect(pending.status).toBe(1);
    expect(pending.stderr).toMatch(/sbom\.spdx\.json is in state 'open'/);
    const empty = run(release(NAMES.map((n) => (n.endsWith('.bundle') ? { ...asset(n), size: 0 } : asset(n)))));
    expect(empty.status).toBe(1);
    expect(empty.stderr).toMatch(/\.bundle is empty/);
  });

  test('fails when the API answers for another tag, or the release is a draft', () => {
    expect(run(release(NAMES.map(asset), { tag_name: 'v1.2.4' })).stderr).toMatch(/another tag than v1\.2\.3/);
    expect(run(release(NAMES.map(asset), { draft: true })).stderr).toMatch(/is a draft/);
  });

  test('fails when no release exists for the tag', () => {
    const result = run(release(NAMES.map(asset)), 'v9.9.9');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/No release found for tag v9\.9\.9/);
  });

  test.each([['main'], ['1.2.3'], [''], ['v1.2.3/../x'], ['-v1.2.3']])('rejects tag %j', (tag) => {
    expect(run(release(NAMES.map(asset)), tag).stderr).toMatch(/not a vX\.Y\.Z tag/);
  });

  test('rejects a malformed repository or manifest', () => {
    expect(run(release(NAMES.map(asset)), 'v1.2.3', '../x').stderr).toMatch(/not owner\/name/);
    const short = manifest.split(' ').slice(1).join(' ');
    expect(run(release(NAMES.map(asset)), 'v1.2.3', 'lgtm-hq/turbo-themes', short).stderr).toMatch(
      /manifest does not list exactly/,
    );
  });
});

// Both paths share verify-sbom-file-signatures.sh: before the upload on this run's
// artifact, after it on the assets downloaded from the release.
describe.each([
  ['verify-sbom-file-signatures.sh on the artifact', 'artifact'],
  ['verify-sbom-release-signatures.sh on the release', 'release'],
] as const)('%s (issue #1342)', { timeout: 30_000 }, (_label, mode) => {
  const SIGNER = 'https://github.com/lgtm-hq/lgtm-ci/.github/workflows/reusable-sbom.yml@' + 'a'.repeat(40);
  const RUN_ID = '4242';
  const ENV = {
    GH_TOKEN: 'x',
    SIGNER_IDENTITY: SIGNER,
    WORKFLOW_REF: 'refs/tags/v1.2.3',
    WORKFLOW_SHA: 'b'.repeat(40),
    WORKFLOW_TRIGGER: 'push',
    RUN_ID,
  };
  /** A bundle whose certificate bytes carry the given run invocation URI. */
  const bundle = (runUri: string): string => {
    const der = Buffer.concat([Buffer.from([0x30, 0x82, 0x0c, 0x4b]), Buffer.from(runUri), Buffer.from([0x30, 0x31])]);
    return JSON.stringify({ verificationMaterial: { certificate: { rawBytes: der.toString('base64') } } });
  };
  const ownRun = `https://github.com/lgtm-hq/turbo-themes/actions/runs/${RUN_ID}/attempts/1`;
  const releaseFiles = (runUri = ownRun) =>
    makeAssets(Object.fromEntries(SIGNED.map((n) => [`${n}.bundle`, bundle(runUri)])));

  /** Each cosign call's arguments, as logged one per line by the fake. */
  const cosignCalls = (log: string): string[][] => {
    if (!existsSync(log)) return [];
    const calls: string[][] = [[]];
    for (const line of readFileSync(log, 'utf8').split('\n').slice(0, -1)) {
      if (line === '--end--') calls.push([]);
      else calls[calls.length - 1].push(line);
    }
    return calls.slice(0, -1);
  };
  const flag = (args: string[], name: string): string | undefined => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
  };
  const expectPinnedCall = (args: string[], name: string): void => {
    expect(flag(args, '--bundle')?.endsWith(`/${name}.bundle`), args.join(' ')).toBe(true);
    expect(flag(args, '--certificate-identity')).toBe(SIGNER);
    expect(flag(args, '--certificate-oidc-issuer')).toBe('https://token.actions.githubusercontent.com');
    expect(flag(args, '--certificate-github-workflow-repository')).toBe('lgtm-hq/turbo-themes');
    expect(flag(args, '--certificate-github-workflow-ref')).toBe('refs/tags/v1.2.3');
    expect(flag(args, '--certificate-github-workflow-sha')).toBe('b'.repeat(40));
    expect(flag(args, '--certificate-github-workflow-trigger')).toBe('push');
    expect(args[0]).toBe('verify-blob');
    expect(args.at(-1)?.endsWith(`/${name}`)).toBe(true);
    expect(args.length).toBe(16);
    for (const arg of args) expect(arg).not.toMatch(/regexp|insecure|offline/);
  };

  /** Runs with a fake gh serving `assets` and a fake cosign logging its arguments. */
  const run = (assets: string, manifest: string, env: Record<string, string> = {}, cosignFails = '') => {
    const log = join(tmp('sbom-cosign-'), 'log');
    const bin = fakeBin({
      gh: [
        'if [[ "$1 $2 $3 $4 $5" == "release download v1.2.3 --repo lgtm-hq/turbo-themes" && "$6" == --dir ]]; then',
        `  cp -R '${assets}'/. "$7"/`,
        'else',
        '  echo "unexpected gh call: $*" >&2; exit 1',
        'fi',
      ].join('\n'),
      cosign: [
        `printf '%s\\n' "$@" '--end--' >> '${log}'`,
        `[[ -n '${cosignFails}' && "\${*: -1}" == *'${cosignFails || 'none'}' ]] && exit 1`,
        'exit 0',
      ].join('\n'),
    });
    const result =
      mode === 'release'
        ? runScript(SIGNATURES, ['lgtm-hq/turbo-themes', 'v1.2.3', manifest], { ...ENV, ...env }, bin)
        : runScript(CORE, ['lgtm-hq/turbo-themes', assets, manifest], { ...ENV, ...env }, bin);
    return { ...result, cosign: cosignCalls(log) };
  };

  test('verifies all three SBOMs against the pinned identity and this run', () => {
    const { dir, manifest } = releaseFiles();
    const result = run(dir, manifest);
    expect(result.status, result.stderr).toBe(0);
    expect(result.cosign).toHaveLength(3);
    for (const [i, name] of SIGNED.entries()) expectPinnedCall(result.cosign[i], name);
    expect(result.stdout).toContain('All 3 SBOMs verify for this run');
  });

  test('fails when cosign rejects a signature', () => {
    const { dir, manifest } = releaseFiles();
    const result = run(dir, manifest, {}, 'sbom.cyclonedx.xml');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/signature of sbom\.cyclonedx\.xml does not verify/);
  });

  test('fails on a bundle signed in another run, even for the same commit', () => {
    const { dir, manifest } = releaseFiles('https://github.com/lgtm-hq/turbo-themes/actions/runs/4241/attempts/1');
    const result = run(dir, manifest);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/was not issued to run 4242/);
  });

  test('fails on a run ID that only shares a prefix with this run', () => {
    const { dir, manifest } = releaseFiles('https://github.com/lgtm-hq/turbo-themes/actions/runs/42421/attempts/1');
    expect(run(dir, manifest).status).toBe(1);
  });

  test('fails on a bundle signed in another repository', () => {
    const { dir, manifest } = releaseFiles(`https://github.com/lgtm-hq/other/actions/runs/${RUN_ID}/attempts/1`);
    expect(run(dir, manifest).status).toBe(1);
  });

  test('fails when the files differ from the checked artifact', () => {
    const { dir, manifest } = releaseFiles();
    writeFileSync(join(dir, 'sbom.spdx.json'), 'replaced\n');
    const result = run(dir, manifest);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/differ from this run's checked artifact/);
    expect(result.cosign).toEqual([]);
  });

  test('fails when there is another file', () => {
    const { dir, manifest } = releaseFiles();
    writeFileSync(join(dir, 'extra.txt'), 'x');
    const result = run(dir, manifest);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/does not hold exactly the six SBOM files/);
    expect(result.cosign).toEqual([]);
  });

  test.each([
    ['a signer regexp', { SIGNER_IDENTITY: 'https://github.com/lgtm-hq/lgtm-ci/.*' }],
    ['a signer at a tag', { SIGNER_IDENTITY: 'https://github.com/lgtm-hq/lgtm-ci/.github/workflows/reusable-sbom.yml@v1' }],
    ['another signer workflow', { SIGNER_IDENTITY: SIGNER.replace('reusable-sbom.yml', 'reusable-x.yml') }],
    ['a short workflow SHA', { WORKFLOW_SHA: 'abc' }],
    ['a non-numeric run ID', { RUN_ID: '1 2' }],
    ['a pull request trigger', { WORKFLOW_TRIGGER: 'pull_request' }],
    ['a malformed ref', { WORKFLOW_REF: 'main' }],
  ])('rejects %s before running cosign', (_label, env) => {
    const { dir, manifest } = releaseFiles();
    const result = run(dir, manifest, env);
    expect(result.status).toBe(1);
    expect(result.cosign).toEqual([]);
  });
});
