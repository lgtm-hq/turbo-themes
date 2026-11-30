import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

// Scripts behind the two Renovate theme sync workflows (issue #884):
// maintenance-renovate-theme-sync-generate.yml (pull_request, untrusted) and
// maintenance-renovate-theme-sync-publish.yml (workflow_run, trusted). The
// publish half only runs from main, so these tests cover each script's
// decisions and the wiring of both files offline.
const CI_DIR = join(__dirname, '../scripts/ci');
const GATE = join(CI_DIR, 'renovate-theme-sync-gate.sh');
const STAGE = join(CI_DIR, 'renovate-theme-sync-stage.sh');
const EXTRACT = join(CI_DIR, 'renovate_theme_sync_extract.py');
const PLAN = join(CI_DIR, 'renovate-theme-sync-plan.sh');

const HEAD_SHA = 'a'.repeat(40);
const MOVED_SHA = 'b'.repeat(40);
const BRANCH = 'renovate/catppuccin-palette-1.x';

let sandbox: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'renovate-theme-sync-'));
});

afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

type ZipEntry = {
  name: string;
  data?: string;
  /** Unix mode including file type bits, e.g. 0o100644 or 0o120777. */
  mode?: number;
  /** Repeat `data` this many times (for size and bomb cases). */
  repeat?: number;
  deflate?: boolean;
  /** Raw bytes as a latin-1 string, for invalid UTF-8. */
  raw?: string;
};

type ZipPatch = {
  index: number;
  central_size?: number;
  local_size?: number;
  encrypt?: boolean;
  corrupt_stream?: boolean;
};

const ZIP_BUILDER = join(__dirname, 'fixtures/renovate-theme-sync/build_zip.py');

/**
 * Build a zip with Python's zipfile, then optionally patch its bytes, so
 * names, modes, sizes and flags can take values no well-behaved archiver
 * would produce.
 */
function buildZip(
  entries: ZipEntry[],
  dir = join(sandbox, 'zip'),
  extra: { patches?: ZipPatch[]; nul_marker?: string } = {},
): string {
  mkdirSync(dir, { recursive: true });
  const zipPath = join(dir, 'renovate-theme-sync.zip');
  const spec = JSON.stringify({ entries, ...extra });
  const result = spawnSync('python3', ['-I', ZIP_BUILDER, zipPath, spec], { encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  return dir;
}

function extract(zipDir: string, extraArgs: string[] = []) {
  const dest = join(sandbox, 'workspace');
  mkdirSync(dest, { recursive: true });
  const listOut = join(sandbox, 'files.txt');
  const result = spawnSync(
    'python3',
    ['-I', EXTRACT, '--zip-dir', zipDir, '--dest', dest, '--list-out', listOut, ...extraArgs],
    { encoding: 'utf8', timeout: 20_000 },
  );
  return { result, dest, listOut };
}

const SYNCED = 'src/themes/packs/catppuccin.synced.ts';
const CONTENT = 'export const flavors = [];\n';

describe('renovate_theme_sync_extract.py', () => {
  test('accepts allowlisted regular files and lists their repo paths', () => {
    const zipDir = buildZip([
      { name: 'src/', mode: 0o040755 },
      { name: 'src/themes/', mode: 0o040755 },
      { name: 'src/themes/packs/', mode: 0o040755 },
      { name: SYNCED, data: CONTENT },
      { name: 'src/themes/packs/rose-pine.synced.ts', data: CONTENT },
    ]);
    const { result, dest, listOut } = extract(zipDir);
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(dest, SYNCED), 'utf8')).toBe(CONTENT);
    expect(readFileSync(listOut, 'utf8')).toBe(
      `${SYNCED}\nsrc/themes/packs/rose-pine.synced.ts\n`,
    );
  });

  test.each([
    ['path outside allowlist', 'src/themes/packs/catppuccin.ts', 'path outside allowlist'],
    ['other directory', 'scripts/sync-catppuccin.mjs', 'path outside allowlist'],
    ['nested below packs', 'src/themes/packs/x/catppuccin.synced.ts', 'path outside allowlist'],
    ['.github workflow', '.github/workflows/evil.yml', '.github paths are refused outright'],
    ['nested .github', 'src/.github/catppuccin.synced.ts', '.github paths are refused outright'],
    ['absolute path', '/src/themes/packs/catppuccin.synced.ts', 'absolute path'],
    ['parent traversal', 'src/themes/packs/../../../catppuccin.synced.ts', "contains '..'"],
    ['leading traversal', '../src/themes/packs/catppuccin.synced.ts', "contains '..'"],
    ['backslash', 'src\\themes\\packs\\catppuccin.synced.ts', 'malformed entry name'],
  ])('rejects %s', (_label, name, message) => {
    const zipDir = buildZip([{ name: SYNCED, data: CONTENT }, { name, data: CONTENT }]);
    const { result, dest, listOut } = extract(zipDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    // Nothing is written when any entry is rejected.
    expect(existsSync(join(dest, SYNCED))).toBe(false);
    expect(existsSync(listOut)).toBe(false);
  });

  test('rejects a symlink entry even on an allowlisted path', () => {
    const zipDir = buildZip([{ name: SYNCED, data: '/etc/passwd', mode: 0o120777 }]);
    const { result, dest } = extract(zipDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('symlink');
    expect(readdirSync(dest)).toEqual([]);
  });

  test.each([
    ['FIFO', 0o010644],
    ['character device', 0o020644],
    ['socket', 0o140644],
  ])('rejects a non-regular %s entry', (_label, mode) => {
    const zipDir = buildZip([{ name: SYNCED, data: CONTENT, mode }]);
    const { result } = extract(zipDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('non-regular file');
  });

  test('rejects an oversized entry', () => {
    const zipDir = buildZip([{ name: SYNCED, data: 'x', repeat: 2048 }]);
    const { result } = extract(zipDir, ['--max-file-bytes', '1024']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('oversized entry');
  });

  test('rejects when entries together exceed the total cap', () => {
    const zipDir = buildZip([
      { name: SYNCED, data: 'x', repeat: 800 },
      { name: 'src/themes/packs/rose-pine.synced.ts', data: 'x', repeat: 800 },
    ]);
    const { result } = extract(zipDir, ['--max-file-bytes', '1024', '--max-total-bytes', '1500']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('total cap');
  });

  test('rejects an oversized downloaded archive before opening it', () => {
    const zipDir = buildZip([{ name: SYNCED, data: 'x', repeat: 4096 }]);
    const { result } = extract(zipDir, ['--max-zip-bytes', '10']);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('downloaded artifact is');
  });

  test('rejects a downloaded artifact that is itself a symlink', () => {
    const real = buildZip([{ name: SYNCED, data: CONTENT }], join(sandbox, 'real'));
    const zipDir = join(sandbox, 'linked');
    mkdirSync(zipDir);
    symlinkSync(join(real, 'renovate-theme-sync.zip'), join(zipDir, 'renovate-theme-sync.zip'));
    const { result } = extract(zipDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('not a regular file');
  });

  test('rejects duplicate entries, binary content and empty artifacts', () => {
    const duplicate = extract(
      buildZip([
        { name: SYNCED, data: CONTENT },
        { name: SYNCED, data: CONTENT },
      ]),
    );
    expect(duplicate.result.stderr).toContain('duplicate entry');
    rmSync(join(sandbox, 'zip'), { recursive: true });
    rmSync(join(sandbox, 'workspace'), { recursive: true });
    const binary = extract(buildZip([{ name: SYNCED, data: 'a\u0000b' }]));
    expect(binary.result.stderr).toContain('NUL bytes');
    rmSync(join(sandbox, 'zip'), { recursive: true });
    rmSync(join(sandbox, 'workspace'), { recursive: true });
    const empty = extract(buildZip([{ name: 'src/', mode: 0o040755 }]));
    expect(empty.result.status).toBe(1);
    expect(empty.result.stderr).toContain('no synced theme files');
  });

  test('rejects a NUL-smuggled name instead of accepting its truncation', () => {
    const zipDir = buildZip(
      [{ name: `${SYNCED}#../../.github/workflows/x.yml`, data: CONTENT }],
      undefined,
      { nul_marker: '#' },
    );
    const { result, dest } = extract(zipDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('malformed entry name');
    expect(readdirSync(dest)).toEqual([]);
  });

  test('rejects a compression bomb by its declared size', () => {
    // 64 MiB of one byte deflates to well under 1 MiB.
    const zipDir = buildZip([
      { name: SYNCED, data: 'x', repeat: 64 * 1024 * 1024, deflate: true },
    ]);
    expect(statSync(join(zipDir, 'renovate-theme-sync.zip')).size).toBeLessThan(1024 * 1024);
    const { result, dest } = extract(zipDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('oversized entry');
    expect(readdirSync(dest)).toEqual([]);
  });

  test.each([
    ['central directory size forged small', { central_size: 100 }],
    ['local and central sizes forged small', { central_size: 100, local_size: 100 }],
  ])('rejects a compression bomb with %s', (_label, patch) => {
    const zipDir = buildZip(
      [{ name: SYNCED, data: 'x', repeat: 8 * 1024 * 1024, deflate: true }],
      undefined,
      { patches: [{ index: 0, ...patch }] },
    );
    const { result, dest } = extract(zipDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      '::error::Theme sync artifact rejected: corrupt or unsupported zip',
    );
    expect(result.stderr).not.toContain('Traceback');
    expect(readdirSync(dest)).toEqual([]);
  });

  test('rejects a size header larger than the real stream', () => {
    const zipDir = buildZip([{ name: SYNCED, data: CONTENT, deflate: true }], undefined, {
      patches: [{ index: 0, central_size: CONTENT.length + 50 }],
    });
    const { result } = extract(zipDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('corrupt or unsupported zip');
    expect(result.stderr).not.toContain('Traceback');
  });

  test('rejects a corrupt deflate stream with a clean error and nothing written', () => {
    const zipDir = buildZip(
      [
        { name: 'src/themes/packs/ayu.synced.ts', data: CONTENT },
        { name: SYNCED, data: CONTENT.repeat(50), deflate: true },
      ],
      undefined,
      { patches: [{ index: 1, corrupt_stream: true }] },
    );
    const { result, dest, listOut } = extract(zipDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/corrupt or unsupported zip: (error|BadZipFile)/);
    expect(result.stderr).not.toContain('Traceback');
    expect(readdirSync(dest)).toEqual([]);
    expect(existsSync(listOut)).toBe(false);
  });

  test('rejects a truncated archive', () => {
    const zipDir = buildZip([{ name: SYNCED, data: CONTENT }]);
    const zipPath = join(zipDir, 'renovate-theme-sync.zip');
    writeFileSync(zipPath, readFileSync(zipPath).subarray(0, 40));
    const { result } = extract(zipDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('corrupt or unsupported zip');
  });

  test('rejects more entries than the entry cap', () => {
    const entries = Array.from({ length: 33 }, (_, i) => ({
      name: `src/themes/packs/t${i}.synced.ts`,
      data: CONTENT,
    }));
    const { result } = extract(buildZip(entries));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('33 entries, over the 32-entry cap');
  });

  test('rejects invalid UTF-8 content', () => {
    const { result } = extract(buildZip([{ name: SYNCED, raw: 'ok \xff\xfe bad' }]));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('not UTF-8 text');
  });

  test('rejects an entry flagged as encrypted', () => {
    const zipDir = buildZip([{ name: SYNCED, data: CONTENT }], undefined, {
      patches: [{ index: 0, encrypt: true }],
    });
    const { result } = extract(zipDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('encrypted entry');
  });

  test('refuses to write through a symlinked destination directory', () => {
    const zipDir = buildZip([{ name: SYNCED, data: CONTENT }]);
    const dest = join(sandbox, 'workspace');
    const outside = join(sandbox, 'outside');
    mkdirSync(outside);
    mkdirSync(join(dest, 'src/themes'), { recursive: true });
    symlinkSync(outside, join(dest, 'src/themes/packs'));
    const { result } = extract(zipDir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('symlink');
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe('renovate-theme-sync-gate.sh (workflow_run publish gate)', () => {
  const RUN_ID = '987654321';
  const GENERATE_PATH = '.github/workflows/maintenance-renovate-theme-sync-generate.yml';
  const base = {
    BASE_REPO: 'lgtm-hq/turbo-themes',
    RUN_ID,
    RUN_EVENT: 'pull_request',
    RUN_CONCLUSION: 'success',
    RUN_PATH: GENERATE_PATH,
    RUN_ACTOR: 'renovate[bot]',
    RUN_TRIGGERING_ACTOR: 'renovate[bot]',
    RUN_HEAD_REPO: 'lgtm-hq/turbo-themes',
    RUN_HEAD_BRANCH: BRANCH,
    RUN_HEAD_SHA: HEAD_SHA,
  };
  const pr = (fields: Partial<Record<'number' | 'user' | 'repo' | 'ref' | 'sha', string>> = {}) =>
    [
      fields.number ?? '1500',
      fields.user ?? 'renovate[bot]',
      fields.repo ?? 'lgtm-hq/turbo-themes',
      fields.ref ?? BRANCH,
      fields.sha ?? HEAD_SHA,
    ].join('\t');
  const artifact = (
    fields: Partial<Record<'id' | 'name' | 'expired' | 'run' | 'sha', string>> = {},
  ) =>
    [
      fields.id ?? '555',
      fields.name ?? 'renovate-theme-sync',
      fields.expired ?? 'false',
      fields.run ?? RUN_ID,
      fields.sha ?? HEAD_SHA,
    ].join('\t');

  /**
   * gh shim: answers the two read-only lookups the gate makes from fixture
   * files (already in the gate's --jq TSV shape) and logs every call's argv,
   * one JSON array per line. Any other call fails the run.
   */
  function gate(
    env: Partial<typeof base> = {},
    api: { pulls?: string[]; artifacts?: string[] } = {},
  ) {
    const bin = join(sandbox, 'bin');
    mkdirSync(bin, { recursive: true });
    const pulls = api.pulls ?? [pr()];
    const artifacts = api.artifacts ?? [artifact()];
    writeFileSync(join(sandbox, 'pulls.tsv'), pulls.length ? `${pulls.join('\n')}\n` : '');
    writeFileSync(
      join(sandbox, 'artifacts.tsv'),
      artifacts.length ? `${artifacts.join('\n')}\n` : '',
    );
    writeFileSync(join(sandbox, 'gh-calls.jsonl'), '');
    writeFileSync(
      join(bin, 'gh'),
      [
        '#!/usr/bin/env node',
        "const fs = require('node:fs');",
        'const args = process.argv.slice(2);',
        `fs.appendFileSync(${JSON.stringify(join(sandbox, 'gh-calls.jsonl'))}, JSON.stringify(args) + '\\n');`,
        "const endpoint = args[3] || '';",
        "if (args[0] === 'api' && args[1] === '-X' && args[2] === 'GET') {",
        "  if (endpoint === 'repos/lgtm-hq/turbo-themes/pulls') {",
        `    process.stdout.write(fs.readFileSync(${JSON.stringify(join(sandbox, 'pulls.tsv'))}, 'utf8')); process.exit(0);`,
        '  }',
        `  if (endpoint === 'repos/lgtm-hq/turbo-themes/actions/runs/${RUN_ID}/artifacts') {`,
        `    process.stdout.write(fs.readFileSync(${JSON.stringify(join(sandbox, 'artifacts.tsv'))}, 'utf8')); process.exit(0);`,
        '  }',
        '}',
        "console.error('unexpected gh call: ' + args.join(' ')); process.exit(64);",
      ].join('\n'),
    );
    chmodSync(join(bin, 'gh'), 0o755);
    const output = join(sandbox, 'github-output');
    writeFileSync(output, '');
    const result = spawnSync('bash', [GATE], {
      cwd: sandbox,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GH_TOKEN: 'read-only-test-value',
        GITHUB_OUTPUT: output,
        ...base,
        ...env,
      },
    });
    const calls = readFileSync(join(sandbox, 'gh-calls.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
    return { result, out: readFileSync(output, 'utf8'), calls };
  }

  test('passes a successful Renovate generate run and resolves PR and artifact', () => {
    const { result, out, calls } = gate();
    expect(result.status, result.stderr).toBe(0);
    expect(out).toContain('proceed=true');
    expect(out).toContain('pr-number=1500');
    expect(out).toContain('artifact-id=555');
    expect(calls).toHaveLength(2);
  });

  test.each([
    ['branch', 'renovate/catppuccin-palette-1.x'],
    ['branch', 'renovate/primer-primitives-11.x'],
    ['branch', 'renovate/rose-pine-palette-4.x'],
  ])('passes the source package %s %s', (_label, ref) => {
    const { result } = gate({ RUN_HEAD_BRANCH: ref }, { pulls: [pr({ ref })] });
    expect(result.status, result.stderr).toBe(0);
  });

  test.each([
    [
      'a same-named workflow at another path',
      { RUN_PATH: '.github/workflows/evil.yml' },
      'is not .github/workflows/maintenance-renovate-theme-sync-generate.yml',
    ],
    ['a push-triggered run', { RUN_EVENT: 'push' }, "triggering event 'push'"],
    ['a pull_request_target run', { RUN_EVENT: 'pull_request_target' }, 'is not pull_request'],
    ['a failed run', { RUN_CONCLUSION: 'failure' }, "concluded 'failure'"],
    ['a skipped run', { RUN_CONCLUSION: 'skipped' }, "concluded 'skipped'"],
    [
      'the publisher\'s own commit (loop guard)',
      { RUN_ACTOR: 'lgtm-release-bot[bot]', RUN_TRIGGERING_ACTOR: 'lgtm-release-bot[bot]' },
      "actor 'lgtm-release-bot[bot]' is not renovate[bot]",
    ],
    ['a human-pushed run', { RUN_ACTOR: 'TurboCoder13' }, "actor 'TurboCoder13' is not renovate[bot]"],
    [
      'a re-run triggered by someone else',
      { RUN_TRIGGERING_ACTOR: 'TurboCoder13' },
      "triggering actor 'TurboCoder13' is not renovate[bot]",
    ],
    ['a forked PR', { RUN_HEAD_REPO: 'someone/turbo-themes' }, "head repository 'someone/turbo-themes'"],
    [
      'a non-source branch',
      { RUN_HEAD_BRANCH: 'renovate/lock-file-maintenance' },
      'does not name a theme source package',
    ],
    ['a short head SHA', { RUN_HEAD_SHA: 'abc123' }, 'not a full commit SHA'],
    ['a non-numeric run id', { RUN_ID: '1;id' }, 'run id is not numeric'],
  ])('refuses %s before any API call', (_label, env, message) => {
    const { result, out, calls } = gate(env);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(out).not.toContain('proceed=true');
    expect(calls).toEqual([]);
  });

  test('skips without failing when the branch has no open PR', () => {
    const { result, out } = gate({}, { pulls: [] });
    expect(result.status, result.stderr).toBe(0);
    expect(out).toContain('proceed=false');
  });

  test('skips a stale run (for example a re-run) once the PR head has moved', () => {
    const { result, out, calls } = gate({}, { pulls: [pr({ sha: MOVED_SHA })] });
    expect(result.status, result.stderr).toBe(0);
    expect(out).toContain('proceed=false');
    expect(result.stdout).toContain(`head moved from ${HEAD_SHA} to ${MOVED_SHA}`);
    // The artifact is never even looked up.
    expect(calls).toHaveLength(1);
  });

  test.each([
    ['two open PRs for the branch', { pulls: [pr(), pr({ number: '1501' })] }, '2 open pull requests'],
    ['a PR not opened by Renovate', { pulls: [pr({ user: 'TurboCoder13' })] }, "author 'TurboCoder13'"],
    ['a PR whose head is a fork', { pulls: [pr({ repo: 'someone/turbo-themes' })] }, 'does not match the run'],
    ['no artifact in the run', { artifacts: [] }, 'has 0 artifacts named renovate-theme-sync'],
    [
      'two same-named artifacts (another job or workflow)',
      { artifacts: [artifact(), artifact({ id: '556' })] },
      'has 2 artifacts named renovate-theme-sync',
    ],
    ['an artifact from another run', { artifacts: [artifact({ run: '111' })] }, 'belongs to run 111'],
    ['an artifact for another head SHA', { artifacts: [artifact({ sha: MOVED_SHA })] }, `at ${MOVED_SHA}`],
    ['an expired artifact', { artifacts: [artifact({ expired: 'true' })] }, 'has expired'],
    ['a malformed artifact id', { artifacts: [artifact({ id: '5;5' })] }, 'unexpected artifact record'],
  ])('refuses %s', (_label, api, message) => {
    const { result, out } = gate({}, api);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(out).not.toContain('proceed=true');
  });

  test('passes a hostile branch name only as data, never as shell', () => {
    const ref = 'renovate/catppuccin-palette-$(touch pwned)`touch pwned2`';
    const { result, calls } = gate({ RUN_HEAD_BRANCH: ref }, { pulls: [pr({ ref })] });
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(sandbox, 'pwned'))).toBe(false);
    expect(existsSync(join(sandbox, 'pwned2'))).toBe(false);
    expect(calls[0]).toContain(`head=lgtm-hq:${ref}`);
  });
});

describe('renovate-theme-sync-stage.sh', () => {
  test('copies only synced files, keeping repo paths', () => {
    const head = join(sandbox, 'head');
    mkdirSync(join(head, 'src/themes/packs'), { recursive: true });
    writeFileSync(join(head, SYNCED), CONTENT);
    writeFileSync(join(head, 'src/themes/packs/catppuccin.ts'), CONTENT);
    const staging = join(sandbox, 'staging');
    const result = spawnSync('bash', [STAGE, head, staging], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(readdirSync(join(staging, 'src/themes/packs'))).toEqual(['catppuccin.synced.ts']);
  });

  test('fails on a symlinked synced file', () => {
    const head = join(sandbox, 'head');
    mkdirSync(join(head, 'src/themes/packs'), { recursive: true });
    symlinkSync('/etc/hosts', join(head, SYNCED));
    const result = spawnSync('bash', [STAGE, head, join(sandbox, 'staging')], {
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Not a regular file');
  });
});

describe('renovate-theme-sync-plan.sh', () => {
  const blobSha = (content: string) =>
    spawnSync('git', ['hash-object', '--no-filters', '--stdin'], {
      input: content,
      encoding: 'utf8',
    }).stdout.trim();

  /**
   * gh shim: answers only the two read-only calls the plan makes and logs
   * every invocation, so a write (or any other call) fails the test.
   */
  function plan(opts: { branchHead: string; headFiles: Record<string, string> }) {
    const bin = join(sandbox, 'bin');
    mkdirSync(bin);
    writeFileSync(join(sandbox, 'gh-calls.log'), '');
    const listing = Object.entries(opts.headFiles)
      .map(([path, content]) => `${path}\t${blobSha(content)}`)
      .join('\n');
    writeFileSync(join(sandbox, 'listing.tsv'), listing ? `${listing}\n` : '');
    writeFileSync(
      join(bin, 'gh'),
      [
        '#!/usr/bin/env bash',
        `echo "$*" >>"${join(sandbox, 'gh-calls.log')}"`,
        `if [[ "$1 $2" == "api repos/lgtm-hq/turbo-themes/branches/${BRANCH}" ]]; then`,
        `  echo "${opts.branchHead}"; exit 0`,
        'fi',
        `if [[ "$1 $2" == "api repos/lgtm-hq/turbo-themes/contents/src/themes/packs?ref=${HEAD_SHA}" ]]; then`,
        `  cat "${join(sandbox, 'listing.tsv')}"; exit 0`,
        'fi',
        'echo "unexpected gh call: $*" >&2; exit 64',
      ].join('\n'),
    );
    chmodSync(join(bin, 'gh'), 0o755);
    const workspace = join(sandbox, 'workspace');
    mkdirSync(join(workspace, 'src/themes/packs'), { recursive: true });
    writeFileSync(join(workspace, SYNCED), CONTENT);
    writeFileSync(join(workspace, 'src/themes/packs/rose-pine.synced.ts'), 'rose\n');
    const listFile = join(sandbox, 'files.txt');
    writeFileSync(listFile, `${SYNCED}\nsrc/themes/packs/rose-pine.synced.ts\n`);
    const output = join(sandbox, 'github-output');
    writeFileSync(output, '');
    const result = spawnSync('bash', [PLAN, listFile], {
      cwd: workspace,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GH_TOKEN: 'read-only-test-value',
        REPOSITORY: 'lgtm-hq/turbo-themes',
        BRANCH,
        HEAD_SHA,
        GITHUB_OUTPUT: output,
      },
    });
    const out = readFileSync(output, 'utf8');
    const files = out.split(/files<<(\S+)\n/)[2]?.split('\n').slice(0, -2) ?? [];
    return { result, out, files: files.filter(Boolean) };
  }

  test('skips without committing when the PR head moved', () => {
    const { result, out } = plan({ branchHead: MOVED_SHA, headFiles: {} });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('moved');
    expect(out).toContain('commit=false');
    // The head-tree read never happens once the head is known to have moved.
    expect(readFileSync(join(sandbox, 'gh-calls.log'), 'utf8').trim().split('\n')).toHaveLength(1);
  });

  test('no diff means no commit (the follow-up run stops here)', () => {
    const { result, out, files } = plan({
      branchHead: HEAD_SHA,
      headFiles: { [SYNCED]: CONTENT, 'src/themes/packs/rose-pine.synced.ts': 'rose\n' },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(out).toContain('commit=false');
    expect(files).toEqual([]);
  });

  test('commits only the files that changed', () => {
    const { result, out, files } = plan({
      branchHead: HEAD_SHA,
      headFiles: {
        [SYNCED]: 'export const flavors = ["old"];\n',
        'src/themes/packs/rose-pine.synced.ts': 'rose\n',
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(out).toContain('commit=true');
    expect(files).toEqual([SYNCED]);
  });

  test('refuses a file that does not exist at the head commit', () => {
    const { result, out } = plan({
      branchHead: HEAD_SHA,
      headFiles: { [SYNCED]: 'export const flavors = ["old"];\n' },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('refusing to add new files');
    expect(out).not.toContain('commit=true');
  });

  test('rejects a HEAD_SHA that is not a full commit SHA', () => {
    const bin = join(sandbox, 'bin');
    mkdirSync(bin);
    const result = spawnSync('bash', [PLAN, join(sandbox, 'none')], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GH_TOKEN: 'x',
        REPOSITORY: 'lgtm-hq/turbo-themes',
        BRANCH,
        HEAD_SHA: 'main',
        GITHUB_OUTPUT: join(sandbox, 'out'),
      },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('not a full commit SHA');
  });
});

describe('two-workflow wiring', () => {
  type Step = {
    name?: string;
    id?: string;
    uses?: string;
    if?: string;
    run?: string;
    with?: Record<string, unknown>;
  };
  type Job = { if: string; permissions: unknown; steps: Step[] };
  type Workflow = { name: string; on: Record<string, unknown>; permissions: unknown; jobs: Record<string, Job> };
  const WORKFLOWS = join(__dirname, '../.github/workflows');
  const GENERATE_FILE = 'maintenance-renovate-theme-sync-generate.yml';
  const PUBLISH_FILE = 'maintenance-renovate-theme-sync-publish.yml';
  const readWorkflow = (file: string) =>
    load(readFileSync(join(WORKFLOWS, file), 'utf8')) as Workflow;
  const generateWf = readWorkflow(GENERATE_FILE);
  const publishWf = readWorkflow(PUBLISH_FILE);
  const generate = generateWf.jobs.generate;
  const publish = publishWf.jobs.publish;
  const stepIndex = (job: Job, predicate: (step: Step) => boolean) => {
    const index = job.steps.findIndex(predicate);
    expect(index).toBeGreaterThanOrEqual(0);
    return index;
  };
  const runs = (script: string) => (step: Step) => JSON.stringify(step).includes(script);
  const CONTAINS_PATTERNS = {
    'github.event.pull_request.head.ref':
      /contains\(github\.event\.pull_request\.head\.ref, '([^']+)'\)/g,
    'github.event.workflow_run.head_branch':
      /contains\(github\.event\.workflow_run\.head_branch, '([^']+)'\)/g,
  };
  const packagesIn = (gate: string, field: keyof typeof CONTAINS_PATTERNS) =>
    [...gate.matchAll(CONTAINS_PATTERNS[field])].map((match) => match[1]).sort();

  test('the single-workflow pull_request_target version is gone', () => {
    expect(existsSync(join(WORKFLOWS, 'maintenance-renovate-theme-sync.yml'))).toBe(false);
  });

  test('generate runs under pull_request with no secrets and a read-only token', () => {
    expect(Object.keys(generateWf.on)).toEqual(['pull_request']);
    expect(generateWf.permissions).toEqual({});
    expect(Object.keys(generateWf.jobs)).toEqual(['generate']);
    expect(generate.permissions).toEqual({ contents: 'read' });
    expect(JSON.stringify(generateWf)).not.toMatch(/secrets\.|github\.token/);
    for (const check of [
      "github.event.pull_request.user.login == 'renovate[bot]'",
      "github.event.sender.login == 'renovate[bot]'",
      'github.event.pull_request.head.repo.full_name == github.repository',
    ]) {
      expect(generate.if).toContain(check);
    }
  });

  test('generate disables sudo, blocks egress and persists no credentials', () => {
    const harden = generate.steps[0];
    expect(harden.uses).toMatch(/^step-security\/harden-runner@[0-9a-f]{40}$/);
    expect(harden.with).toMatchObject({
      'egress-policy': 'block',
      'disable-sudo-and-containers': true,
    });
    expect(String(harden.with?.['allowed-endpoints']).trim().split(/\s+/)).toEqual([
      'github.com:443',
      'registry.npmjs.org:443',
      'release-assets.githubusercontent.com:443',
    ]);
    const checkouts = generate.steps.filter((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkouts).toHaveLength(2);
    for (const checkout of checkouts) {
      expect(checkout.with?.['persist-credentials']).toBe(false);
    }
    expect(checkouts[0].with?.ref).toBe('${{ github.event.pull_request.base.sha }}');
    expect(generate.steps.some((step) => step.uses?.startsWith('./'))).toBe(false);
  });

  test('publish runs on workflow_run of generate, by name, on completion', () => {
    expect(publishWf.on).toEqual({
      workflow_run: { workflows: [generateWf.name], types: ['completed'] },
    });
    expect(publishWf.permissions).toEqual({});
    expect(publish.permissions).toEqual({
      actions: 'read',
      contents: 'read',
      'pull-requests': 'read',
    });
  });

  test('the publish job gate checks path, event, conclusion, actors and repository', () => {
    for (const check of [
      `github.event.workflow_run.path == '.github/workflows/${GENERATE_FILE}'`,
      "github.event.workflow_run.event == 'pull_request'",
      "github.event.workflow_run.conclusion == 'success'",
      "github.event.workflow_run.actor.login == 'renovate[bot]'",
      "github.event.workflow_run.triggering_actor.login == 'renovate[bot]'",
      'github.event.workflow_run.head_repository.full_name == github.repository',
    ]) {
      expect(publish.if).toContain(check);
    }
    const script = readFileSync(GATE, 'utf8');
    expect(script).toContain(`readonly GENERATE_WORKFLOW='.github/workflows/${GENERATE_FILE}'`);
  });

  test('the gate script and both if: blocks list the same source packages', () => {
    const declared = readFileSync(GATE, 'utf8').match(/^readonly SOURCE_PACKAGES=\(([^)]*)\)$/m);
    expect(declared).not.toBeNull();
    const scriptPackages = declared![1].trim().split(/\s+/).sort();
    expect(scriptPackages.length).toBeGreaterThan(0);
    expect(packagesIn(generate.if, 'github.event.pull_request.head.ref')).toEqual(scriptPackages);
    expect(packagesIn(publish.if, 'github.event.workflow_run.head_branch')).toEqual(scriptPackages);
  });

  test('no run step interpolates expressions; values reach shell through env', () => {
    for (const job of [generate, publish]) {
      for (const step of job.steps) {
        if (step.run !== undefined) expect(step.run).not.toContain('${{');
      }
    }
  });

  test('publish mints the token only after gate, download, validation and planning', () => {
    expect(publish.steps[0].with).toMatchObject({ 'egress-policy': 'block' });
    const gateStep = stepIndex(publish, runs('renovate-theme-sync-gate.sh'));
    const download = stepIndex(publish, (s) => !!s.uses?.startsWith('actions/download-artifact@'));
    const extract = stepIndex(publish, runs('renovate_theme_sync_extract.py'));
    const plan = stepIndex(publish, runs('renovate-theme-sync-plan.sh'));
    const token = stepIndex(publish, (s) => !!s.uses?.startsWith('actions/create-github-app-token@'));
    const commit = stepIndex(publish, (s) => !!s.uses?.includes('/create-signed-commit@'));
    const order = [gateStep, download, extract, plan, token, commit];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(publish.steps[gateStep].id).toBe('gate');
    for (const index of [download, extract, plan]) {
      expect(publish.steps[index].if).toBe("steps.gate.outputs.proceed == 'true'");
    }
    expect(publish.steps[download].with).toMatchObject({
      'artifact-ids': '${{ steps.gate.outputs.artifact-id }}',
      'run-id': '${{ github.event.workflow_run.id }}',
      'skip-decompress': true,
    });
    expect(publish.steps[download].with?.name).toBeUndefined();
    publish.steps.forEach((step, index) => {
      if (index !== token) expect(JSON.stringify(step)).not.toContain('secrets.');
    });
    const tokenStep = publish.steps[token];
    expect(tokenStep.if).toBe("steps.plan.outputs.commit == 'true'");
    expect(tokenStep.with?.repositories).toBe('${{ github.event.repository.name }}');
    expect(tokenStep.with?.['permission-contents']).toBe('write');
  });

  test('the commit appends with expected-head from the workflow_run payload', () => {
    const commit = publish.steps.find((s) => s.uses?.includes('/create-signed-commit@'))!;
    expect(commit.uses).toMatch(
      /^lgtm-hq\/lgtm-ci\/\.github\/actions\/create-signed-commit@[0-9a-f]{40}$/,
    );
    expect(commit.if).toBe("steps.plan.outputs.commit == 'true'");
    expect(commit.with?.mode).toBe('append');
    expect(commit.with?.['expected-head']).toBe('${{ github.event.workflow_run.head_sha }}');
    expect(commit.with?.branch).toBe('${{ github.event.workflow_run.head_branch }}');
    expect(commit.with?.files).toBe('${{ steps.plan.outputs.files }}');
  });
});
