import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { afterEach, describe, expect, test } from 'vitest';
import { evaluate, render } from './helpers/gha-expression';
import { scrubbedEnv } from './helpers/scrubbed-env';

// Issue #1536: lgtm-ci v0.117.0's SBOM release uploader takes the artifact by
// ID and uploads nothing unless it holds exactly the files listed in
// expected-digests. These tests run the workflow's own expressions through
// the shared evaluator to show that the uploader gets the artifact the sbom
// job uploaded and the digests of the files sbom-signature-precheck verified.
// Whether the uploader honours them is tested in lgtm-ci; a real release run
// is the end-to-end proof.

const ROOT = join(__dirname, '..');
const WORKFLOW = join(ROOT, '.github/workflows/release-publish-pr.yml');
const SCRIPTS = join(ROOT, 'scripts/ci');
const DIGESTS = join(SCRIPTS, 'sbom-expected-digests.sh');
const CHECK = join(SCRIPTS, 'check-sbom-artifact.sh');
const UPLOADER = 'lgtm-hq/lgtm-ci/.github/workflows/reusable-sbom-release-upload.yml';
const DOWNLOAD = 'actions/download-artifact';

interface Step {
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  needs?: string[];
  uses?: string;
  with?: Record<string, unknown>;
  outputs?: Record<string, string>;
  steps?: Step[];
}

const jobs = (load(readFileSync(WORKFLOW, 'utf8')) as { jobs: Record<string, Job> }).jobs;
const upload = jobs['sbom-release-upload'];
const pre = jobs['sbom-signature-precheck'];
const action = (s: Step): string => (s.uses ?? '').split('@')[0];
const downloadStep = (job: Job): Step | undefined => job.steps?.find((s) => action(s) === DOWNLOAD);

/** The release files, as the scripts define them. */
const NAMES = spawnSync('bash', ['-c', 'source "$1"; printf "%s\\n" "${SBOM_RELEASE_FILES[@]}"', '_', join(SCRIPTS, 'sbom-release-lib.sh')], {
  encoding: 'utf8',
  env: scrubbedEnv(),
})
  .stdout.trim()
  .split('\n');

const temps: string[] = [];
const tmp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sha256 = (data: string): string => createHash('sha256').update(data).digest('hex');

/** Writes the six files into <dir>; returns their contents by name. */
const writeFixture = (dir: string): Record<string, string> => {
  mkdirSync(dir, { recursive: true });
  const contents: Record<string, string> = {};
  for (const name of NAMES) {
    contents[name] = `content of ${name}\n`;
    writeFileSync(join(dir, name), contents[name]);
  }
  return contents;
};

/** Parses a GITHUB_OUTPUT file: name=value and name<<DELIM ... DELIM records. */
const parseOutputs = (file: string): Record<string, string> => {
  const map: Record<string, string> = {};
  const lines = readFileSync(file, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const multi = /^([^=<]+)<<(.+)$/.exec(lines[i]);
    if (multi) {
      const end = lines.indexOf(multi[2], i + 1);
      if (end === -1) throw new Error(`unterminated output ${multi[1]}`);
      map[multi[1]] = lines.slice(i + 1, end).join('\n');
      i = end;
    } else if (lines[i].includes('=')) {
      const eq = lines[i].indexOf('=');
      map[lines[i].slice(0, eq)] = lines[i].slice(eq + 1);
    }
  }
  return map;
};

const run = (command: string, env: Record<string, string>) =>
  spawnSync('bash', ['-c', command], { cwd: ROOT, encoding: 'utf8', env: { ...scrubbedEnv(), ...env } });

/** check-sbom-artifact.sh's manifest of <dir>. */
const manifestOf = (dir: string): string => {
  const result = run(`"${CHECK}" "$DIR"`, { DIR: dir, GITHUB_OUTPUT: '' });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
};

/** Context in which every job's outputs are decoys except the ones given. */
const needsWith = (real: Record<string, Record<string, string>>): Record<string, unknown> => {
  const needs: Record<string, unknown> = {};
  for (const id of Object.keys(jobs)) {
    needs[id] = {
      outputs: real[id] ?? { 'artifact-id': `decoy-${id}`, 'artifact-name': `decoy-${id}`, digests: `decoy-${id}` },
    };
  }
  return { needs };
};

describe('release-publish-pr.yml: one SBOM artifact (issue #1536)', () => {
  const sbomOutputs = { 'artifact-id': '4711', 'artifact-name': String(jobs.sbom.with?.['artifact-name']) };
  const context = needsWith({ sbom: sbomOutputs });

  test('every job that reads the SBOM artifact takes the sbom job\'s artifact ID', () => {
    const readers = Object.entries(jobs)
      .filter(([, job]) => downloadStep(job) || (job.uses ?? '').startsWith(`${UPLOADER}@`))
      .map(([id]) => id)
      .sort();
    expect(readers).toEqual(['sbom-artifact-check', 'sbom-release-upload', 'sbom-signature-precheck']);
    for (const id of readers) {
      const job = jobs[id];
      expect(job.needs, id).toContain('sbom');
      const value = downloadStep(job)?.with?.['artifact-ids'] ?? job.with?.['artifact-id'];
      expect(render(String(value), context), id).toBe('4711');
    }
  });

  test('no job selects the artifact by name', () => {
    for (const [id, job] of Object.entries(jobs)) {
      const download = downloadStep(job);
      if (download) expect(download.with, id).not.toHaveProperty('name');
    }
    // The uploader uses the name only in its messages once the ID is set; it
    // still comes from the sbom job, not a second copy of the literal.
    expect(render(String(upload.with?.['artifact-name']), context)).toBe(sbomOutputs['artifact-name']);
  });
});

describe('release-publish-pr.yml: digests of the verified files (issue #1536)', () => {
  const steps = pre.steps ?? [];
  const verifyIndex = steps.findIndex((s) => s.run?.includes('verify-sbom-file-signatures.sh'));
  const digestStep = steps.find((s) => s.id === 'digests');

  test('the digest step runs after the verification, on the same files, only if it passed', () => {
    expect(verifyIndex).toBeGreaterThan(-1);
    expect(digestStep).toBeDefined();
    expect(steps.indexOf(digestStep as Step)).toBeGreaterThan(verifyIndex);
    expect(digestStep?.if).toBeUndefined();
    const context = { runner: { temp: '/runner/tmp' }, ...needsWith({ 'sbom-artifact-check': { manifest: 'm' } }) };
    const renderEnv = (step: Step | undefined, key: string): string => render(String(step?.env?.[key]), context);
    const downloaded = render(String(downloadStep(pre)?.with?.path), context);
    expect(renderEnv(digestStep, 'ARTIFACT_DIR')).toBe(downloaded);
    expect(renderEnv(steps[verifyIndex], 'ARTIFACT_DIR')).toBe(downloaded);
    expect(renderEnv(digestStep, 'SBOM_MANIFEST')).toBe('m');
    expect(renderEnv(steps[verifyIndex], 'SBOM_MANIFEST')).toBe('m');
  });

  test('the uploader receives the digests the step computed, and requires them', () => {
    // Run the workflow's step as written, with its env rendered from a
    // runner context whose temp directory holds this run's artifact.
    const temp = tmp('sbom-runner-');
    const contents = writeFixture(join(temp, 'sbom-artifact'));
    const manifest = manifestOf(join(temp, 'sbom-artifact'));
    const stepContext = { runner: { temp }, ...needsWith({ 'sbom-artifact-check': { manifest } }) };
    const env = Object.fromEntries(
      Object.entries(digestStep?.env ?? {}).map(([key, value]) => [key, render(value, stepContext)]),
    );
    const outputFile = join(temp, 'github_output');
    writeFileSync(outputFile, '');
    const result = run(String(digestStep?.run), { ...env, GITHUB_OUTPUT: outputFile });
    expect(result.status, result.stderr).toBe(0);

    const stepOutputs = parseOutputs(outputFile);
    const jobOutput = evaluate(String(pre.outputs?.digests), { steps: { digests: { outputs: stepOutputs } } });
    const uploaderInput = render(
      String(upload.with?.['expected-digests']),
      needsWith({ 'sbom-signature-precheck': { digests: String(jobOutput) } }),
    );
    expect(uploaderInput).toBe(NAMES.map((n) => `${sha256(contents[n])}  ${n}`).join('\n'));
    expect(upload.needs).toContain('sbom-signature-precheck');
    expect(upload.with?.['require-expected-digests']).toBe(true);
    expect(upload.with).not.toHaveProperty('replace-existing-assets');
  });
});

describe('sbom-expected-digests.sh (issue #1536)', { timeout: 30_000 }, () => {
  const digests = (dir: string, manifest: string, outputFile = '') =>
    run(`"${DIGESTS}" "$DIR" "$MANIFEST"`, { DIR: dir, MANIFEST: manifest, GITHUB_OUTPUT: outputFile });
  const fixture = (): { dir: string; manifest: string; contents: Record<string, string> } => {
    const dir = join(tmp('sbom-digests-'), 'artifact');
    const contents = writeFixture(dir);
    return { dir, manifest: manifestOf(dir), contents };
  };

  test('prints one sha256sum line per verified file and writes the digests output', () => {
    const { dir, manifest, contents } = fixture();
    const outputFile = join(tmp('sbom-out-'), 'out');
    writeFileSync(outputFile, '');
    const result = digests(dir, manifest, outputFile);
    expect(result.status, result.stderr).toBe(0);
    const lines = result.stdout.trimEnd().split('\n');
    expect(lines).toEqual(NAMES.map((n) => `${sha256(contents[n])}  ${n}`));
    for (const line of lines) expect(line).toMatch(/^[0-9a-f]{64} {2}[A-Za-z0-9._-]+$/);
    expect(parseOutputs(outputFile)).toEqual({ digests: lines.join('\n') });
  });

  test.each([
    ['an unexpected file', (d: string) => writeFileSync(join(d, 'sbom.syft.json'), 'x'), /does not hold exactly the six/],
    ['a hidden file', (d: string) => writeFileSync(join(d, '.extra'), 'x'), /does not hold exactly the six/],
    ['a missing file', (d: string) => rmSync(join(d, 'sbom.spdx.json.bundle')), /does not hold exactly the six/],
    ['a nested directory', (d: string) => mkdirSync(join(d, 'sbom-release-assets')), /does not hold exactly the six/],
    ['a changed file', (d: string) => writeFileSync(join(d, 'sbom.spdx.json'), 'other\n'), /differ from this run's checked artifact/],
  ])('fails on %s and writes no output', (_label, mutate, message) => {
    const { dir, manifest } = fixture();
    mutate(dir);
    const outputFile = join(tmp('sbom-out-'), 'out');
    writeFileSync(outputFile, '');
    const result = digests(dir, manifest, outputFile);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(message);
    expect(result.stdout).toBe('');
    expect(readFileSync(outputFile, 'utf8')).toBe('');
  });

  test.each([
    ['empty', () => ''],
    ['one file short', (m: string) => m.split(' ').slice(1).join(' ')],
    ['a file twice', (m: string) => `${m} ${m.split(' ')[0]}`],
  ])('rejects a manifest that is %s', (_label, change) => {
    const { dir, manifest } = fixture();
    const result = digests(dir, change(manifest));
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/manifest does not list exactly the six SBOM files/);
  });

  test('needs exactly two arguments', () => {
    expect(run(`"${DIGESTS}" only-one`, {}).status).toBe(2);
  });
});
