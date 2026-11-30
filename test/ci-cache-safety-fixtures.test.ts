import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';
import {
  analyze as analyzeRepo,
  loadRepo,
  localActionPath,
  needsReferences,
  wrappedExpressions,
  type Findings,
  type Repo,
} from './helpers/ci-cache-safety';

// Fixture repositories for the issue #1473 detector. Each `unsafe` fixture is
// a gap a reviewer found in the first version of the detector: it must be
// reported. The `safe` fixtures guard against a detector that flags everything.

const SETUP_ENV = readFileSync(join(__dirname, '../.github/actions/setup-env/action.yml'), 'utf8');
const SHA = 'a'.repeat(40);

/**
 * Fixture shorthand: an action key without `/` names a directory under
 * .github/actions, and `./x` names `x` at the repository root. The detector
 * itself only takes whole repository-relative paths.
 */
const analyze = (repo: Repo): Findings =>
  analyzeRepo({
    ...repo,
    actions: Object.fromEntries(
      Object.entries(repo.actions).map(([k, v]) => [
        k.startsWith('./') ? k.slice(2) : k.includes('/') ? k : `.github/actions/${k}`,
        v,
      ]),
    ),
  });

/** All offender lists flattened, for "reported somewhere" assertions. */
const offenders = (f: Findings): string[] => [
  ...f.nodeModules,
  ...f.prefixRestore,
  ...f.publishingCache,
  ...f.unanalysable,
];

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

// Review round 1 of #1527: shapes that got past the first #1499 change.
const useLocal = (path: string): string => `      - uses: ${path}\n`;
/** n0 .. n5 each call the next composite; n6, seven deep, downloads the artifact. */
const NESTED: Record<string, string> = Object.fromEntries([
  ...[0, 1, 2, 3, 4, 5].map((i) => [`n${i}`, composite(useLocal(`./.github/actions/n${i + 1}`))]),
  ['n6', composite(step('actions/download-artifact', { name: 'dist' }))],
]);
const CACHE_ACTION = composite(EXACT_CACHE);

const round2: Array<[string, Repo]> = [
  [
    "a needs read after '}}' inside a string literal",
    { workflows: { 'w.yml': chain(RUN("${{ format('}}{0}', needs.build.outputs.file) }}")) }, actions: {} },
  ],
  ["toJSON(needs) after '}}' inside a string literal", { workflows: { 'w.yml': chain(RUN("${{ format('}}', toJSON(needs)) }}")) }, actions: {} }],
  ['an expression with no closing braces', { workflows: { 'w.yml': chain(RUN('${{ needs.build.outputs.file')) }, actions: {} }],
  ['a download seven composites deep', { workflows: { 'w.yml': chain(useLocal('./.github/actions/n0')) }, actions: NESTED }],
  [
    'a composite that calls itself',
    { workflows: { 'w.yml': chain(useLocal('./.github/actions/loop')) }, actions: { loop: composite(useLocal('./.github/actions/loop')) } },
  ],
  [
    'a cache composite named ./.github/actions/./cache',
    { workflows: { 'w.yml': wf(job(PERMS_OIDC, useLocal('./.github/actions/./cache'))) }, actions: { cache: CACHE_ACTION } },
  ],
  [
    'a cache composite named ././.github/actions/cache',
    { workflows: { 'w.yml': wf(job(PERMS_OIDC, useLocal('././.github/actions/cache'))) }, actions: { cache: CACHE_ACTION } },
  ],
  [
    'a cache composite outside .github/actions',
    { workflows: { 'w.yml': wf(job(PERMS_OIDC, useLocal('./tools/cache'))) }, actions: { 'tools/cache': CACHE_ACTION } },
  ],
  ['a local action outside the repository', { workflows: { 'w.yml': wf(job(PERMS_OIDC, useLocal('./../elsewhere/cache'))) }, actions: {} }],
  [
    'ACTIONS/CACHE in a publishing job',
    { workflows: { 'w.yml': wf(job(PERMS_OIDC, EXACT_CACHE.replace(/actions\/cache/g, 'ACTIONS/CACHE'))) }, actions: {} },
  ],
  [
    'Actions/Download-Artifact feeding a publishing job',
    { workflows: { 'w.yml': chain(step('Actions/Download-Artifact', { name: 'dist' })) }, actions: {} },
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
  ["a publishing job that reads only needs['build'].result", { workflows: { 'w.yml': chain(RUN("${{ needs['build'].result }}")) }, actions: {} }],
  [
    'a publishing job that reads only needs.*.result',
    { workflows: { 'w.yml': chain(RUN("${{ contains(needs.*.result, 'failure') }}")) }, actions: {} },
  ],
  [
    'a publishing job calling ./.github/actions/./noop',
    { workflows: { 'w.yml': chain(useLocal('./.github/actions/./noop')) }, actions: { noop: composite(RUN('hi')) } },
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
      expect(analyzeRepo(loadRepo(root)).nodeModules).not.toEqual([]);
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
    expect(analyze(conservative1499[3][1]).unanalysable).toEqual([
      'w.yml#pub: uses ./tools/fetch, which cannot be resolved to a local action in the repository',
    ]);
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
    expect(refs('${{ toJSON(needs) }}').dynamic).toEqual(['${{ toJSON(needs) }}']);
    expect(refs("${{ needs['a'].result }} ${{ needs.*.result }} ${{ needs.a.RESULT }}")).toEqual({ ids: new Set(), dynamic: [] });
    expect([...refs("${{ needs['a'].outputs }} ${{ needs.a.result-x }}").ids]).toEqual(['a']);
    expect(refs('${{ needs.*.outputs.x }}').dynamic).toEqual(['${{ needs.*.outputs.x }}']);
    expect(refs('needs.a.outputs.x outside an expression').ids.size).toBe(0);
    expect([...needsReferences({ if: 'needs.a.outputs.ok' }).ids]).toEqual(['a']);
  });
});

describe('issue #1499 review round 1 (PR #1527)', () => {
  test.each(round2)('reports %s', (_name, repo) => {
    expect(offenders(analyze(repo))).not.toEqual([]);
  });

  test('expressions end at the first }} outside a string literal', () => {
    expect(wrappedExpressions("a ${{ format('}}{0}', x) }} b ${{ 'it''s }}' }}")).toEqual([
      { text: " format('}}{0}', x) ", terminated: true },
      { text: " 'it''s }}' ", terminated: true },
    ]);
    expect(wrappedExpressions('${{ x')).toEqual([{ text: ' x', terminated: false }]);
  });

  test('cut-short expansion and unresolvable paths are unanalysable', () => {
    const why = (repo: Repo): string[] => analyze(repo).unanalysable;
    expect(why(round2[3][1])).toEqual(['w.yml#pub: uses ./.github/actions/n6, which is nested more than 6 composites deep']);
    expect(why(round2[4][1])).toEqual(['w.yml#pub: uses ./.github/actions/loop, which is part of a composite cycle']);
    expect(why(round2[8][1])).toEqual([
      'w.yml#j: uses ./../elsewhere/cache, which cannot be resolved to a local action in the repository',
    ]);
    expect(localActionPath('././.github/actions/./x/')).toBe('.github/actions/x');
    expect(localActionPath('./a/../../b')).toBeUndefined();
  });

  test('a bare permissions: key at both levels counts as the repository default', () => {
    const f = analyze({ workflows: { 'w.yml': wf(job('    permissions:\n', EXACT_CACHE), 'permissions:\n') }, actions: {} });
    expect(f.defaultPermissions).toEqual(['w.yml#j']);
    expect(f.publishingJobs).toEqual(['w.yml#j']);
  });

  test('loadRepo expands local actions outside .github/actions and refuses symlinked ones', () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-cache-safety-'));
    try {
      mkdirSync(join(root, '.github/workflows'), { recursive: true });
      mkdirSync(join(root, '.github/actions'), { recursive: true });
      mkdirSync(join(root, 'tools/cache'), { recursive: true });
      mkdirSync(join(root, 'outside'), { recursive: true });
      writeFileSync(join(root, 'tools/cache/action.yml'), CACHE_ACTION);
      writeFileSync(join(root, 'outside/action.yml'), CACHE_ACTION);
      symlinkSync(join(root, 'outside'), join(root, '.github/actions/link'));
      writeFileSync(join(root, '.github/workflows/a.yml'), wf(job(PERMS_OIDC, useLocal('./tools/cache'))));
      writeFileSync(join(root, '.github/workflows/b.yml'), wf(job(PERMS_OIDC, useLocal('./.github/actions/link'))));
      const f = analyzeRepo(loadRepo(root));
      expect(f.publishingCache.some((s) => s.startsWith('a.yml#j: tools/cache > '))).toBe(true);
      expect(f.unanalysable).toEqual([
        'b.yml#j: uses ./.github/actions/link, which cannot be resolved to a local action in the repository',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // main's tracer searched the whole job text for `needs.<job>.outputs`; every
  // shape it caught must still put the cached build job in the publishing chain.
  test.each([
    ['in run', RUN('${{ needs.build.outputs.file }}')],
    ['after a quoted }}', RUN("${{ format('}}{0}', needs.build.outputs.file) }}")],
    ['after an escaped quote and }}', RUN("${{ format('it''s }}', needs.build.outputs.file) }}")],
    ['after another expression', RUN("${{ 'a' }}${{ needs.build.outputs.file }}")],
    ['with no closing braces', RUN('${{ needs.build.outputs.file')],
    ['inside fromJSON', RUN('${{ fromJSON(needs.build.outputs.list)[0] }}')],
    ['as a bracket property', RUN("${{ needs.build.outputs['file'] }}")],
    ['in a bare if:', "      - if: needs.build.outputs.ok == 'true'\n        run: echo x\n"],
    ['in with:', step('some/action', { value: '${{ needs.build.outputs.file }}' })],
  ])('no regression from main: needs.build.outputs %s', (_name, pubSteps) => {
    const text = chain(pubSteps);
    const pub = (load(text) as { jobs: Record<string, unknown> }).jobs.pub;
    expect(JSON.stringify(pub).includes('needs.build.outputs'), 'main caught this shape').toBe(true);
    const f = analyze({ workflows: { 'w.yml': text }, actions: {} });
    expect(f.publishingJobs).toContain('w.yml#build');
    expect(f.publishingCache.some((s) => s.startsWith('w.yml#build:'))).toBe(true);
  });
});

// Re-check of PR #1527: a root-level action `foo` must not alias
// `.github/actions/foo`; the detector keys actions by their whole path.
describe('issue #1499 local action paths are not aliased', () => {
  const NOOP = composite(RUN('hi'));
  const CACHE_ACTION = composite(EXACT_CACHE);
  const PUBLISH_FOO = wf(job(PERMS_OIDC, '      - uses: ./.github/actions/foo\n'));
  const CALLS_ROOT_FOO = composite('      - uses: ./foo\n');

  test.each([
    ['the .github/actions entry first', { '.github/actions/foo': CACHE_ACTION, foo: NOOP }],
    ['the root entry first', { foo: NOOP, '.github/actions/foo': CACHE_ACTION }],
  ])('a root-level foo does not hide .github/actions/foo (%s)', (_name, actions) => {
    const f = analyzeRepo({
      workflows: { 'w.yml': PUBLISH_FOO },
      actions: { ...actions, '.github/actions/other': CALLS_ROOT_FOO },
    });
    expect(f.publishingCache.some((x) => x.startsWith('w.yml#j: .github/actions/foo > '))).toBe(true);
  });

  const onDisk = (files: Record<string, string>, check: (f: Findings) => void): void => {
    const root = mkdtempSync(join(tmpdir(), 'ci-cache-safety-'));
    try {
      mkdirSync(join(root, '.github/workflows'), { recursive: true });
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(join(root, path, '..'), { recursive: true });
        writeFileSync(join(root, path), text);
      }
      check(analyzeRepo(loadRepo(root)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test('loaded from disk, a root-level foo does not hide .github/actions/foo', () => {
    onDisk(
      {
        '.github/workflows/w.yml': PUBLISH_FOO,
        '.github/actions/foo/action.yml': CACHE_ACTION,
        '.github/actions/other/action.yml': CALLS_ROOT_FOO,
        'foo/action.yml': NOOP,
      },
      (f) => {
        expect(f.publishingCache.some((x) => x.startsWith('w.yml#j: .github/actions/foo > '))).toBe(true);
        expect(f.unanalysable).toEqual([]);
      },
    );
  });

  test('a root-level noop ./foo is accepted', () => {
    onDisk({ '.github/workflows/w.yml': wf(job(PERMS_OIDC, '      - uses: ./foo\n')), 'foo/action.yml': NOOP }, (f) => {
      expect(offenders(f)).toEqual([]);
    });
  });

  test('a root-level ./foo with a cache step in a publishing job is reported', () => {
    onDisk({ '.github/workflows/w.yml': wf(job(PERMS_OIDC, '      - uses: ./foo\n')), 'foo/action.yml': CACHE_ACTION }, (f) => {
      expect(f.publishingCache.some((x) => x.startsWith('w.yml#j: foo > '))).toBe(true);
    });
  });

  test('a single-segment root action ./tools is expanded', () => {
    onDisk({ '.github/workflows/w.yml': wf(job(PERMS_OIDC, '      - uses: ./tools\n')), 'tools/action.yml': CACHE_ACTION }, (f) => {
      expect(f.publishingCache.some((x) => x.startsWith('w.yml#j: tools > '))).toBe(true);
      expect(f.unanalysable).toEqual([]);
    });
  });

  test('a symlinked action.yml does not fall through to a harmless action.yaml', () => {
    const root = mkdtempSync(join(tmpdir(), 'ci-cache-safety-'));
    try {
      mkdirSync(join(root, '.github/workflows'), { recursive: true });
      mkdirSync(join(root, 'tools/x'), { recursive: true });
      writeFileSync(join(root, 'hidden.yml'), CACHE_ACTION);
      symlinkSync(join(root, 'hidden.yml'), join(root, 'tools/x/action.yml'));
      writeFileSync(join(root, 'tools/x/action.yaml'), NOOP);
      writeFileSync(join(root, '.github/workflows/w.yml'), wf(job(PERMS_OIDC, '      - uses: ./tools/x\n')));
      expect(analyzeRepo(loadRepo(root)).unanalysable).toEqual([
        'w.yml#j: uses ./tools/x, which cannot be resolved to a local action in the repository',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('actions with the same basename in different directories keep their own content', () => {
    onDisk(
      {
        '.github/workflows/w.yml': wf(job(PERMS_OIDC, '      - uses: ./a/x\n      - uses: ./b/x\n')),
        'a/x/action.yml': CACHE_ACTION,
        'b/x/action.yml': NOOP,
      },
      (f) => {
        expect(f.publishingCache.filter((x) => x.startsWith('w.yml#j: a/x > '))).not.toEqual([]);
        expect(f.publishingCache.filter((x) => x.startsWith('w.yml#j: b/x > '))).toEqual([]);
        expect(f.unanalysable).toEqual([]);
      },
    );
    onDisk(
      {
        '.github/workflows/w.yml': wf(job(PERMS_OIDC, '      - uses: ./a/x\n      - uses: ./b/x\n')),
        'a/x/action.yml': NOOP,
        'b/x/action.yml': CACHE_ACTION,
      },
      (f) => {
        expect(f.publishingCache.filter((x) => x.startsWith('w.yml#j: a/x > '))).toEqual([]);
        expect(f.publishingCache.filter((x) => x.startsWith('w.yml#j: b/x > '))).not.toEqual([]);
      },
    );
  });
});
