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

// Scripts behind .github/workflows/maintenance-renovate-theme-sync.yml
// (issue #884). The workflow itself only runs from main under
// pull_request_target, so these tests cover each script's decisions offline.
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

describe('renovate-theme-sync-gate.sh', () => {
  const base = {
    PR_AUTHOR: 'renovate[bot]',
    SENDER: 'renovate[bot]',
    HEAD_REF: BRANCH,
    HEAD_REPO: 'lgtm-hq/turbo-themes',
    BASE_REPO: 'lgtm-hq/turbo-themes',
  };
  const gate = (env: Partial<typeof base>) =>
    spawnSync('bash', [GATE], { encoding: 'utf8', env: { ...process.env, ...base, ...env } });

  test.each([
    'renovate/catppuccin-palette-1.x',
    'renovate/primer-primitives-11.x',
    'renovate/rose-pine-palette-4.x',
  ])('passes renovate[bot] on %s', (ref) => {
    const result = gate({ HEAD_REF: ref });
    expect(result.status, result.stderr).toBe(0);
  });

  test.each(['dependabot[bot]', 'renovate', 'TurboCoder13', 'renovate[bot] '])(
    'refuses non-Renovate author %j',
    (author) => {
      const result = gate({ PR_AUTHOR: author });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('is not renovate[bot]');
    },
  );

  // Loop guard: the synchronize fired by the publisher's own commit is sent
  // by the release App's bot account, never by renovate[bot].
  test.each(['release-app[bot]', 'TurboCoder13', 'other-automation[bot]'])(
    'loop guard: refuses an event sent by %s',
    (sender) => {
      const result = gate({ SENDER: sender });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`event sender '${sender}' is not renovate[bot]`);
    },
  );

  test('a Renovate rebase (sender renovate[bot]) still regenerates', () => {
    expect(gate({ SENDER: 'renovate[bot]' }).status).toBe(0);
  });

  test('refuses a branch that does not name a source package', () => {
    const result = gate({ HEAD_REF: 'renovate/lock-file-maintenance' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('does not name a theme source package');
  });

  test('refuses a head branch from a fork', () => {
    const result = gate({ HEAD_REPO: 'someone/turbo-themes' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('head repository');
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

  test('commits only changed and new files', () => {
    const { result, out, files } = plan({
      branchHead: HEAD_SHA,
      headFiles: { [SYNCED]: 'export const flavors = ["old"];\n' },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(out).toContain('commit=true');
    expect(files).toEqual([SYNCED, 'src/themes/packs/rose-pine.synced.ts']);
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

describe('maintenance-renovate-theme-sync.yml wiring', () => {
  type Step = { name?: string; id?: string; uses?: string; if?: string; with?: Record<string, unknown> };
  type Job = { if: string; permissions: unknown; steps: Step[]; needs?: string[] };
  const workflowText = readFileSync(
    join(__dirname, '../.github/workflows/maintenance-renovate-theme-sync.yml'),
    'utf8',
  );
  const workflow = load(workflowText) as {
    on: Record<string, unknown>;
    permissions: unknown;
    jobs: { generate: Job; publish: Job };
  };
  const { generate, publish } = workflow.jobs;
  const stepIndex = (job: Job, predicate: (step: Step) => boolean) => {
    const index = job.steps.findIndex(predicate);
    expect(index).toBeGreaterThanOrEqual(0);
    return index;
  };
  const runs = (job: Job, script: string) => (step: Step) =>
    JSON.stringify(step).includes(script);

  test('runs from main under pull_request_target with no default permissions', () => {
    expect(Object.keys(workflow.on)).toEqual(['pull_request_target']);
    expect(workflow.permissions).toEqual({});
    expect(generate.permissions).toEqual({ contents: 'read' });
    expect(publish.permissions).toEqual({ contents: 'read' });
    expect(publish.needs).toEqual(['generate']);
  });

  test('both job gates are identical and check author, sender and repository', () => {
    expect(generate.if).toBe(publish.if);
    for (const gate of [generate.if, publish.if]) {
      expect(gate).toContain("github.event.pull_request.user.login == 'renovate[bot]'");
      expect(gate).toContain("github.event.sender.login == 'renovate[bot]'");
      expect(gate).toContain('github.event.pull_request.head.repo.full_name == github.repository');
    }
  });

  test('the gate script and both if: blocks list the same source packages', () => {
    const script = readFileSync(GATE, 'utf8');
    const declared = script.match(/^readonly SOURCE_PACKAGES=\(([^)]*)\)$/m);
    expect(declared).not.toBeNull();
    const scriptPackages = declared![1].trim().split(/\s+/).sort();
    for (const gate of [generate.if, publish.if]) {
      const ifPackages = [...gate.matchAll(/contains\(github\.event\.pull_request\.head\.ref, '([^']+)'\)/g)]
        .map((match) => match[1])
        .sort();
      expect(ifPackages).toEqual(scriptPackages);
    }
  });

  test('generate holds no secrets, persists no credentials and runs without sudo', () => {
    expect(JSON.stringify(generate)).not.toMatch(/secrets\.|github\.token/);
    const harden = generate.steps[0];
    expect(harden.uses).toMatch(/^step-security\/harden-runner@[0-9a-f]{40}$/);
    expect(harden.with).toMatchObject({
      'egress-policy': 'block',
      'disable-sudo-and-containers': true,
    });
    const checkouts = generate.steps.filter((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkouts).toHaveLength(2);
    for (const checkout of checkouts) {
      expect(checkout.with?.['persist-credentials']).toBe(false);
    }
    // Nothing is loaded from the head checkout as an action.
    expect(generate.steps.some((step) => step.uses?.startsWith('./'))).toBe(false);
  });

  test('publish mints the token only after gate, validation and planning', () => {
    const harden = publish.steps[0];
    expect(harden.with).toMatchObject({ 'egress-policy': 'block' });
    const gate = stepIndex(publish, runs(publish, 'renovate-theme-sync-gate.sh'));
    const download = stepIndex(publish, (s) => !!s.uses?.startsWith('actions/download-artifact@'));
    const extract = stepIndex(publish, runs(publish, 'renovate_theme_sync_extract.py'));
    const plan = stepIndex(publish, runs(publish, 'renovate-theme-sync-plan.sh'));
    const token = stepIndex(publish, (s) => !!s.uses?.startsWith('actions/create-github-app-token@'));
    const commit = stepIndex(publish, (s) => !!s.uses?.includes('/create-signed-commit@'));
    expect([gate, download, extract, plan, token, commit]).toEqual(
      [gate, download, extract, plan, token, commit].slice().sort((a, b) => a - b),
    );
    expect(token).toBeGreaterThan(plan);
    expect(publish.steps[download].with?.['skip-decompress']).toBe(true);
    // Secrets appear only in the token step.
    publish.steps.forEach((step, index) => {
      if (index !== token) expect(JSON.stringify(step)).not.toContain('secrets.');
    });
    const tokenStep = publish.steps[token];
    expect(tokenStep.if).toBe("steps.plan.outputs.commit == 'true'");
    expect(tokenStep.with?.repositories).toBe('${{ github.event.repository.name }}');
    expect(tokenStep.with?.['permission-contents']).toBe('write');
  });

  test('the commit appends with expected-head from the event payload', () => {
    const commit = publish.steps.find((s) => s.uses?.includes('/create-signed-commit@'))!;
    expect(commit.uses).toMatch(/^lgtm-hq\/lgtm-ci\/\.github\/actions\/create-signed-commit@[0-9a-f]{40}$/);
    expect(commit.if).toBe("steps.plan.outputs.commit == 'true'");
    expect(commit.with?.mode).toBe('append');
    expect(commit.with?.['expected-head']).toBe('${{ github.event.pull_request.head.sha }}');
    expect(commit.with?.branch).toBe('${{ github.event.pull_request.head.ref }}');
    expect(commit.with?.files).toBe('${{ steps.plan.outputs.files }}');
  });
});
