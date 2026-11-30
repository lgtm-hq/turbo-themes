import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { analyze, loadRepo, needsReferences, type Findings, type Repo } from './helpers/ci-cache-safety';

// Fixture repositories for the issue #1473 detector. Each `unsafe` fixture is
// a gap a reviewer found in the first version of the detector: it must be
// reported. The `safe` fixtures guard against a detector that flags everything.

const SETUP_ENV = readFileSync(join(__dirname, '../.github/actions/setup-env/action.yml'), 'utf8');
const SHA = 'a'.repeat(40);

/** All offender lists flattened, for "reported somewhere" assertions. */
const offenders = (f: Findings): string[] => [...f.nodeModules, ...f.prefixRestore, ...f.publishingCache];

function wf(body: string, head = ''): string {
  return `name: Fixture\non: push\n${head}jobs:\n${body}`;
}

const job = (perms: string, steps: string): string =>
  `  j:\n    runs-on: ubuntu-latest\n${perms}    steps:\n${steps}`;

const PERMS_READ = '    permissions:\n      contents: read\n';
const PERMS_OIDC = '    permissions:\n      contents: read\n      id-token: write\n';

const step = (uses: string, withBlock: Record<string, string> = {}): string => {
  const w = Object.entries(withBlock);
  return (
    `      - name: ${uses}\n        uses: ${uses}@${SHA} # v1.0.0\n` +
    (w.length ? `        with:\n${w.map(([k, v]) => `          ${k}: ${v}\n`).join('')}` : '')
  );
};

const PREFIX_CACHE = step('actions/cache', { path: '~/.bun/install/cache', key: 'k-1', 'restore-keys': 'k-' });
const EXACT_CACHE = step('actions/cache', { path: '~/.bun/install/cache', key: 'k-1' });

const unsafe: Array<[string, Repo]> = [
  [
    'a secret in workflow-level env',
    {
      workflows: { 'w.yml': wf(job(PERMS_READ, EXACT_CACHE), 'env:\n  NPM_TOKEN: ${{ secrets.NPM_TOKEN }}\n') },
      actions: {},
    },
  ],
  ['actions: write as a publishing scope', { workflows: { 'w.yml': wf(job('    permissions:\n      actions: write\n', step('oven-sh/setup-bun'))) }, actions: {} }],
  ['no permissions block at job or workflow level', { workflows: { 'w.yml': wf(job('', PREFIX_CACHE)) }, actions: {} }],
  [
    'a credential job calling a local composite that restores a cache',
    {
      workflows: { 'w.yml': wf(job(PERMS_OIDC, '      - uses: ./.github/actions/scratch\n')) },
      actions: { scratch: `name: s\nruns:\n  using: composite\n  steps:\n${step('oven-sh/setup-bun').replace(/^ {6}/gm, '    ')}` },
    },
  ],
  ['actions/setup-python with cache', { workflows: { 'w.yml': wf(job(PERMS_OIDC, step('actions/setup-python', { cache: 'pip' }))) }, actions: {} }],
  ['actions/setup-go with its default cache', { workflows: { 'w.yml': wf(job(PERMS_OIDC, step('actions/setup-go'))) }, actions: {} }],
  [
    'actions/setup-node with cache',
    { workflows: { 'w.yml': wf(job(PERMS_OIDC, step('actions/setup-node', { cache: 'npm', 'package-manager-cache': 'false' }))) }, actions: {} },
  ],
  [
    'actions/setup-node with cache-dependency-path',
    {
      workflows: { 'w.yml': wf(job(PERMS_OIDC, step('actions/setup-node', { 'cache-dependency-path': 'bun.lock', 'package-manager-cache': 'false' }))) },
      actions: {},
    },
  ],
  ['actions/cache/save in a publishing job', { workflows: { 'w.yml': wf(job(PERMS_OIDC, step('actions/cache/save', { path: 'x', key: 'k' }))) }, actions: {} }],
  ['actions/cache/restore in a publishing job', { workflows: { 'w.yml': wf(job(PERMS_OIDC, step('actions/cache/restore', { path: 'x', key: 'k' }))) }, actions: {} }],
  [
    'node_modules cached by an action.yaml composite',
    {
      workflows: {},
      actions: { 'yaml-ext': `name: s\nruns:\n  using: composite\n  steps:\n${step('actions/cache', { path: 'node_modules', key: 'k' }).replace(/^ {6}/gm, '    ')}` },
    },
  ],
  [
    'a Pages report producer restoring a cache',
    {
      workflows: { 'w.yml': wf(job(PERMS_READ, EXACT_CACHE + step('actions/upload-artifact', { name: 'report-html', path: 'out' }))) },
      actions: {},
      manifest: { bundles: [{ workflow: 'Fixture', artifact: 'report-html' }] },
    },
  ],
  [
    'a matrix Pages report producer restoring a cache',
    {
      workflows: {
        'w.yml': wf(
          '  j:\n    runs-on: ubuntu-latest\n' +
            PERMS_READ +
            '    strategy:\n      matrix:\n        lang:\n          - artifact: report-html\n' +
            '    steps:\n' +
            EXACT_CACHE +
            step('actions/upload-artifact', { name: '${{ matrix.lang.artifact }}', path: 'out' }),
        ),
      },
      actions: {},
      manifest: { bundles: [{ workflow: 'Fixture', artifact: 'report-html' }] },
    },
  ],
  [
    'a publishing job using setup-env with its default cache input',
    {
      workflows: { 'w.yml': wf(job(PERMS_OIDC, '      - uses: ./.github/actions/setup-env\n        with:\n          cache: \'true\'\n')) },
      actions: { 'setup-env': SETUP_ENV },
    },
  ],
];

// Issue #1499: a cached build job feeding a publishing job, written in forms
// the first tracer did not follow, and a job left on the repository default
// token. `build` restores an exact-key cache and holds no credential; `pub`
// holds id-token: write and needs `build`.
const composite = (steps: string): string => `name: s\nruns:\n  using: composite\n  steps:\n${steps.replace(/^ {6}/gm, '    ')}`;
const chain = (pubSteps: string, pubExtra = ''): string =>
  wf(
    `  build:\n    runs-on: ubuntu-latest\n${PERMS_READ}    steps:\n${EXACT_CACHE}` +
      `  pub:\n    runs-on: ubuntu-latest\n    needs: build\n${pubExtra}${PERMS_OIDC}    steps:\n${pubSteps}`,
  );
const RUN = (cmd: string): string => `      - run: echo "${cmd}"\n`;

const bypasses1499: Array<[string, Repo]> = [
  [
    'a publishing job downloading the build artifact inside a local composite',
    {
      workflows: { 'w.yml': chain('      - uses: ./.github/actions/fetch\n') },
      actions: { fetch: composite(step('actions/download-artifact', { name: 'dist' })) },
    },
  ],
  [
    "a publishing job reading needs['build'].outputs.file",
    { workflows: { 'w.yml': chain(RUN("${{ needs['build'].outputs.file }}")) }, actions: {} },
  ],
  ['a publishing job reading toJSON(needs)', { workflows: { 'w.yml': chain(RUN('${{ toJSON(needs) }}')) }, actions: {} }],
  [
    'a job with no permissions at any level and an exact-key cache',
    { workflows: { 'w.yml': wf(job('', EXACT_CACHE)) }, actions: {} },
  ],
];

// Further forms #1499 asks to treat conservatively.
const conservative1499: Array<[string, Repo]> = [
  ['a publishing job reading needs[matrix.dep]', { workflows: { 'w.yml': chain(RUN('${{ needs[matrix.dep].outputs.file }}')) }, actions: {} }],
  ['a publishing job reading needs.*', { workflows: { 'w.yml': chain(RUN('${{ join(needs.*.outputs.file) }}')) }, actions: {} }],
  [
    'a publishing job reading NEEDS.BUILD.outputs in a bare if:',
    { workflows: { 'w.yml': chain("      - if: NEEDS.BUILD.outputs.ok == 'true'\n        run: echo x\n") }, actions: {} },
  ],
  ['a publishing job calling a local action that cannot be expanded', { workflows: { 'w.yml': chain('      - uses: ./tools/fetch\n') }, actions: {} }],
  [
    'a job whose permissions are an expression',
    { workflows: { 'w.yml': wf(job('    permissions: ${{ fromJSON(vars.PERMS) }}\n', EXACT_CACHE)) }, actions: {} },
  ],
];

const safe: Array<[string, Repo]> = [
  [
    'a publishing job that needs a cached job only for ordering',
    { workflows: { 'w.yml': chain(RUN("${{ needs.build.result }} ${{ format('needs.build.outputs.{0}', 'x') }}"), "    if: needs.build.result == 'success'\n") }, actions: {} },
  ],
  [
    'a publishing job calling a local composite that downloads nothing',
    {
      workflows: { 'w.yml': chain('      - uses: ./.github/actions/noop\n') },
      actions: { noop: composite(RUN('hi')) },
    },
  ],
  ['a job with workflow-level read permissions and an exact-key cache', { workflows: { 'w.yml': wf(job('', EXACT_CACHE), 'permissions:\n  contents: read\n') }, actions: {} }],
  ['a read-only job with an exact-key cache', { workflows: { 'w.yml': wf(job(PERMS_READ, EXACT_CACHE)) }, actions: {} }],
  [
    'a publishing job using setup-env with cache false',
    {
      workflows: { 'w.yml': wf(job(PERMS_OIDC, "      - uses: ./.github/actions/setup-env\n        with:\n          cache: 'false'\n")) },
      actions: { 'setup-env': SETUP_ENV },
    },
  ],
  [
    'a publishing job using setup-env with no cache input (safe default)',
    { workflows: { 'w.yml': wf(job(PERMS_OIDC, '      - uses: ./.github/actions/setup-env\n')) }, actions: { 'setup-env': SETUP_ENV } },
  ],
];

describe('issue #1473 detector fixtures', () => {
  test('loads composite actions named action.yaml', () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-cache-safety-'));
    try {
      mkdirSync(join(root, '.github/workflows'), { recursive: true });
      mkdirSync(join(root, '.github/actions/yaml-ext'), { recursive: true });
      writeFileSync(
        join(root, '.github/actions/yaml-ext/action.yaml'),
        `name: s\nruns:\n  using: composite\n  steps:\n${step('actions/cache', { path: 'node_modules', key: 'k' }).replace(/^ {6}/gm, '    ')}`,
      );
      expect(analyze(loadRepo(root)).nodeModules).not.toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(unsafe)('reports %s', (_name, repo) => {
    expect(offenders(analyze(repo))).not.toEqual([]);
  });

  test.each(safe)('accepts %s', (_name, repo) => {
    expect(offenders(analyze(repo))).toEqual([]);
  });
});

describe('issue #1499 bypass fixtures', () => {
  test.each(bypasses1499)('reports %s', (_name, repo) => {
    expect(offenders(analyze(repo))).not.toEqual([]);
  });

  test.each(conservative1499)('reports %s', (_name, repo) => {
    expect(offenders(analyze(repo))).not.toEqual([]);
  });

  test('the cached build job is the one reported, not only the publishing job', () => {
    for (const [name, repo] of [...bypasses1499.slice(0, 3), ...conservative1499.slice(0, 4)]) {
      const f = analyze(repo);
      expect(f.publishingJobs, name).toContain('w.yml#build');
      expect(f.publishingCache.some((s) => s.startsWith('w.yml#build:')), name).toBe(true);
    }
  });

  test('forms that name no job are listed as unanalysable', () => {
    expect(analyze(bypasses1499[2][1]).unanalysable).toEqual(['w.yml#pub: ${{ toJSON(needs) }}']);
    expect(analyze(conservative1499[3][1]).unanalysable).toEqual(['w.yml#pub: uses ./tools/fetch, which cannot be expanded']);
    expect(analyze(bypasses1499[1][1]).unanalysable).toEqual([]);
  });

  test('a job with no permissions at any level is listed and treated as publishing', () => {
    const f = analyze(bypasses1499[3][1]);
    expect(f.defaultPermissions).toEqual(['w.yml#j']);
    expect(f.publishingJobs).toEqual(['w.yml#j']);
  });

  test('needsReferences reads named, bracket and dynamic forms', () => {
    const refs = (expr: string) => needsReferences({ steps: [{ run: expr }] });
    expect([...refs("${{ needs.a.outputs.x }} ${{ needs['B-1'].outputs.y }} ${{ needs.c }}").ids].sort()).toEqual(['a', 'b-1', 'c']);
    expect([...refs('${{ needs.a.result }}').ids]).toEqual([]);
    expect(refs("${{ format('{0}', 'needs.a.outputs') }}")).toEqual({ ids: new Set(), dynamic: [] });
    expect(refs('${{ toJSON(needs) }}').dynamic).toEqual(['toJSON(needs)']);
    expect(refs('needs.a.outputs.x outside an expression').ids.size).toBe(0);
    expect([...needsReferences({ if: 'needs.a.outputs.ok' }).ids]).toEqual(['a']);
  });
});
