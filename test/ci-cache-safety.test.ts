import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';
import { analyze } from './helpers/ci-cache-safety/analyze';
import { loadRepo } from './helpers/ci-cache-safety/repo';
import { loadLane } from './helpers/release-notifier';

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
      'release-version-pr.yml#version-pr',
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
  });

  // Issue #1499: every job's dependencies and local actions are ones the
  // detector can read. (Jobs with no permissions block are still treated as
  // publishing; requiring every job to declare permissions is left to lintro.)
  test('no job has dependencies or local actions the detector cannot read', () => {
    expect(findings.unanalysable).toEqual([]);
  });
});

// Issue #1347: the PyPI release is built by a job with no publishing identity
// and no cache, and uploaded by a job that only verifies and uploads that
// job's artifact.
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
  const allowlist = (job: SplitJob): string[] =>
    String(stepUsing(job, 'step-security/harden-runner')?.with?.['allowed-endpoints'] ?? '')
      .split(/\s+/)
      .filter(Boolean);
  const runScripts = (job: SplitJob): string[] =>
    job.steps.flatMap((s) => [...(s.run ?? '').matchAll(/\.\/scripts\/[\w./-]+/g)].map((m) => m[0]));

  test('the workflow has exactly a build and a publish job, plus the failure notifier (#1344)', () => {
    // The notifier is an lgtm-ci reusable call that builds and publishes
    // nothing; release-failure-notifier.test.ts pins what it may do.
    expect(loadLane('publish-python.yml').producers.sort()).toEqual(['build', 'publish']);
  });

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
    expect(allowlist(build)).toContain('registry.npmjs.org:443');
    expect(allowlist(build)).not.toContain('upload.pypi.org:443');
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
    const hosts = allowlist(publish);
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

// Each case runs bash and python3 several times; allow for a loaded machine.
describe('PyPI release artifact verification (issue #1347)', { timeout: 30_000 }, () => {
  const SEAL = join(ROOT, 'scripts/ci/seal-python-dist.sh');
  const VERIFY = join(ROOT, 'scripts/ci/verify-python-dist.sh');
  const RELEASE_VERSION = join(ROOT, 'scripts/ci/python-release-version.sh');
  // Writes a minimal wheel and sdist; argv: dir, file version, metadata version, summary.
  const MAKE_DIST = [
    'import io, sys, tarfile, zipfile',
    'from pathlib import Path',
    'd, fv, mv, summary = Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]',
    'meta = f"Metadata-Version: 2.4\\nName: turbo-themes\\nVersion: {mv}\\nSummary: {summary}\\n\\n".encode()',
    'with zipfile.ZipFile(d / f"turbo_themes-{fv}-py3-none-any.whl", "w") as z:',
    '    z.writestr(f"turbo_themes-{fv}.dist-info/METADATA", meta)',
    'with tarfile.open(d / f"turbo_themes-{fv}.tar.gz", "w:gz") as t:',
    '    info = tarfile.TarInfo(f"turbo_themes-{fv}/PKG-INFO")',
    '    info.size = len(meta)',
    '    t.addfile(info, io.BytesIO(meta))',
  ].join('\n');
  const run = (script: string, args: string[]) =>
    spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '' } });
  // A `uv build` output directory: the wheel, the sdist and uv's .gitignore.
  const makeDist = (fileVersion: string, metaVersion = fileVersion, summary = 'themes'): string => {
    const dir = mkdtempSync(join(tmpdir(), 'pydist-'));
    const made = spawnSync('python3', ['-I', '-c', MAKE_DIST, dir, fileVersion, metaVersion, summary], {
      encoding: 'utf8',
    });
    expect(made.status, made.stderr).toBe(0);
    writeFileSync(join(dir, '.gitignore'), '*');
    return dir;
  };
  /** Seal like the build job; returns the staged artifact directory and the SHA256SUMS digest. */
  const seal = (dist: string, version: string): { artifact: string; digest: string } => {
    const artifact = `${dist}-artifact`;
    const result = run(SEAL, [dist, artifact, version]);
    expect(result.status, result.stderr).toBe(0);
    const digest = result.stdout.match(/SHA-256 of SHA256SUMS: ([0-9a-f]{64})/)?.[1];
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    return { artifact, digest: digest as string };
  };
  const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
  const WHEEL = 'turbo_themes-1.2.3-py3-none-any.whl';

  test('a sealed artifact holds only the release files and verifies against the tag and build digest', () => {
    const { artifact, digest } = seal(makeDist('1.2.3'), '1.2.3');
    expect(readdirSync(artifact).sort()).toEqual(['SHA256SUMS', WHEEL, 'turbo_themes-1.2.3.tar.gz']);
    const result = run(VERIFY, [artifact, '1.2.3', digest]);
    expect(result.status, result.stderr).toBe(0);
  });

  test('a different artifact than the build job sealed fails, even when self-consistent', () => {
    const { digest } = seal(makeDist('1.2.3'), '1.2.3');
    const planted = seal(makeDist('1.2.3', '1.2.3', 'planted'), '1.2.3');
    expect(planted.digest).not.toBe(digest);
    const result = run(VERIFY, [planted.artifact, '1.2.3', digest]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/the build job reported/);
  });

  test('a file changed after sealing fails its checksum', () => {
    const { artifact, digest } = seal(makeDist('1.2.3'), '1.2.3');
    appendFileSync(join(artifact, WHEEL), 'x');
    expect(run(VERIFY, [artifact, '1.2.3', digest]).status).not.toBe(0);
  });

  test('a checksum manifest that is a symlink fails, even when its content matches', () => {
    const { artifact, digest } = seal(makeDist('1.2.3'), '1.2.3');
    const real = join(artifact, 'SHA256SUMS');
    const moved = `${artifact}-sums`;
    renameSync(real, moved);
    symlinkSync(moved, real);
    const result = run(VERIFY, [artifact, '1.2.3', digest]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/SHA256SUMS is not a regular file/);
  });

  test('the workflow cannot mask a failing tag validator', () => {
    const text = readFileSync(join(ROOT, '.github/workflows/publish-python.yml'), 'utf8');
    // `echo "x=$(cmd)"` succeeds even when cmd fails; the version must be
    // assigned in its own statement so the step stops.
    expect(text).not.toMatch(/echo "version=\$\(/);
    expect(text.match(/version="\$\(\.\/scripts\/ci\/python-release-version\.sh /g)).toHaveLength(2);
  });

  test('an artifact for another version than the tag fails', () => {
    const { artifact, digest } = seal(makeDist('1.2.3'), '1.2.3');
    const result = run(VERIFY, [artifact, '1.2.4', digest]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/exactly the release files for 1\.2\.4/);
  });

  test('metadata naming another version fails sealing and verification', () => {
    const mismatched = makeDist('1.2.3', '9.9.9');
    expect(run(SEAL, [mismatched, `${mismatched}-artifact`, '1.2.3']).status).not.toBe(0);
    // Swap the mismatched wheel into a sealed artifact and rewrite its checksums.
    const { artifact } = seal(makeDist('1.2.3'), '1.2.3');
    writeFileSync(join(artifact, WHEEL), readFileSync(join(mismatched, WHEEL)));
    const sums = readFileSync(join(artifact, 'SHA256SUMS'), 'utf8')
      .split('\n')
      .map((line) => (line.endsWith(`  ${WHEEL}`) ? `${sha256(join(artifact, WHEEL))}  ${WHEEL}` : line))
      .join('\n');
    writeFileSync(join(artifact, 'SHA256SUMS'), sums);
    const result = run(VERIFY, [artifact, '1.2.3', sha256(join(artifact, 'SHA256SUMS'))]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/declares turbo-themes 9\.9\.9/);
  });

  test('an extra file in the artifact fails', () => {
    const { artifact, digest } = seal(makeDist('1.2.3'), '1.2.3');
    writeFileSync(join(artifact, 'extra.whl'), '');
    expect(run(VERIFY, [artifact, '1.2.3', digest]).status).toBe(1);
  });

  test('a build output with another wheel or a missing sdist fails sealing', () => {
    const extra = makeDist('1.2.3');
    writeFileSync(join(extra, 'turbo_themes-1.2.2-py3-none-any.whl'), '');
    expect(run(SEAL, [extra, `${extra}-artifact`, '1.2.3']).status).toBe(1);
    const missing = makeDist('1.2.3');
    rmSync(join(missing, 'turbo_themes-1.2.3.tar.gz'));
    expect(run(SEAL, [missing, `${missing}-artifact`, '1.2.3']).status).toBe(1);
  });

  test('a malformed build digest fails', () => {
    const { artifact } = seal(makeDist('1.2.3'), '1.2.3');
    expect(run(VERIFY, [artifact, '1.2.3', '']).status).toBe(1);
  });

  test.each([
    ['tag', 'v1.2.3', 0, '1.2.3'],
    ['tag', 'v0.44.109', 0, '0.44.109'],
    ['branch', 'main', 1, ''],
    ['branch', 'v1.2.3', 1, ''],
    ['tag', 'latest', 1, ''],
    ['tag', '1.2.3', 1, ''],
  ])('release version from %s %s exits %i', (type, name, status, version) => {
    const result = run(RELEASE_VERSION, [type, name]);
    expect(result.status, result.stderr).toBe(status);
    expect(result.stdout.trim()).toBe(version);
  });
});
