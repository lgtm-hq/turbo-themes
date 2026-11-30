import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { analyze, loadRepo, type Findings, type Repo } from './helpers/ci-cache-safety';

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

const safe: Array<[string, Repo]> = [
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
