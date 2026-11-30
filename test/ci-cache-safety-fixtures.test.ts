import { describe, expect, test } from 'vitest';
import { analyze } from './helpers/ci-cache-safety/analyze';
import {
  analyzeOnDisk,
  EXACT_CACHE,
  job,
  offenders,
  PERMS_OIDC,
  PERMS_READ,
  PREFIX_CACHE,
  SETUP_ENV,
  step,
  wf,
} from './helpers/ci-cache-safety/fixtures';
import type { Repo } from './helpers/ci-cache-safety/types';

// Fixture repositories for the issue #1473 detector. Each `unsafe` fixture is
// a gap a reviewer found in the first version of the detector: it must be
// reported. The `safe` fixtures guard against a detector that flags everything.
// Issue #1499 cases live in ci-cache-safety-needs.test.ts and
// ci-cache-safety-local-actions.test.ts.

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
      actions: { '.github/actions/scratch': `name: s\nruns:\n  using: composite\n  steps:\n${step('oven-sh/setup-bun').replace(/^ {6}/gm, '    ')}` },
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
      actions: { '.github/actions/yaml-ext': `name: s\nruns:\n  using: composite\n  steps:\n${step('actions/cache', { path: 'node_modules', key: 'k' }).replace(/^ {6}/gm, '    ')}` },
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
      actions: { '.github/actions/setup-env': SETUP_ENV },
    },
  ],
];

const safe: Array<[string, Repo]> = [
  ['a read-only job with an exact-key cache', { workflows: { 'w.yml': wf(job(PERMS_READ, EXACT_CACHE)) }, actions: {} }],
  [
    'a publishing job using setup-env with cache false',
    {
      workflows: { 'w.yml': wf(job(PERMS_OIDC, "      - uses: ./.github/actions/setup-env\n        with:\n          cache: 'false'\n")) },
      actions: { '.github/actions/setup-env': SETUP_ENV },
    },
  ],
  [
    'a publishing job using setup-env with no cache input (safe default)',
    { workflows: { 'w.yml': wf(job(PERMS_OIDC, '      - uses: ./.github/actions/setup-env\n')) }, actions: { '.github/actions/setup-env': SETUP_ENV } },
  ],
];

describe('issue #1473 detector fixtures', () => {
  test('loads composite actions named action.yaml', () => {
    const f = analyzeOnDisk({
      '.github/actions/yaml-ext/action.yaml': `name: s\nruns:\n  using: composite\n  steps:\n${step('actions/cache', { path: 'node_modules', key: 'k' }).replace(/^ {6}/gm, '    ')}`,
    });
    expect(f.nodeModules).not.toEqual([]);
  });

  test.each(unsafe)('reports %s', (_name, repo) => {
    expect(offenders(analyze(repo))).not.toEqual([]);
  });

  test.each(safe)('accepts %s', (_name, repo) => {
    expect(offenders(analyze(repo))).toEqual([]);
  });
});
