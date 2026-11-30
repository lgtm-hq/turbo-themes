import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { analyze } from './helpers/ci-cache-safety/analyze';
import {
  analyzeOnDisk,
  CACHE_ACTION,
  chain,
  composite,
  EXACT_CACHE,
  job,
  NOOP_ACTION,
  offenders,
  PERMS_OIDC,
  step,
  useLocal,
  wf,
} from './helpers/ci-cache-safety/fixtures';
import { localActionPath } from './helpers/ci-cache-safety/local-actions';
import type { Findings, Repo } from './helpers/ci-cache-safety/types';

// Issue #1499: local actions are expanded wherever they live in the
// repository, keyed by their whole normalised path, and any that cannot be
// expanded makes the job unanalysable rather than silently safe.

/** n0 .. n5 each call the next composite; n6, seven deep, downloads the artifact. */
const NESTED: Record<string, string> = Object.fromEntries([
  ...[0, 1, 2, 3, 4, 5].map((i) => [`.github/actions/n${i}`, composite(useLocal(`./.github/actions/n${i + 1}`))]),
  ['.github/actions/n6', composite(step('actions/download-artifact', { name: 'dist' }))],
]);
const publishes = (uses: string): string => wf(job(PERMS_OIDC, useLocal(uses)));
const hasCacheVia = (f: Findings, prefix: string): boolean => f.publishingCache.some((x) => x.startsWith(prefix));

describe('issue #1499: resolving local actions', () => {
  test.each<[string, Repo]>([
    ['a download seven composites deep', { workflows: { 'w.yml': chain(useLocal('./.github/actions/n0')) }, actions: NESTED }],
    [
      'a composite that calls itself',
      { workflows: { 'w.yml': chain(useLocal('./.github/actions/loop')) }, actions: { '.github/actions/loop': composite(useLocal('./.github/actions/loop')) } },
    ],
    ['a cache composite named ./.github/actions/./cache', { workflows: { 'w.yml': publishes('./.github/actions/./cache') }, actions: { '.github/actions/cache': CACHE_ACTION } }],
    ['a cache composite named ././.github/actions/cache', { workflows: { 'w.yml': publishes('././.github/actions/cache') }, actions: { '.github/actions/cache': CACHE_ACTION } }],
    ['a cache composite outside .github/actions', { workflows: { 'w.yml': publishes('./tools/cache') }, actions: { 'tools/cache': CACHE_ACTION } }],
    ['a local action outside the repository', { workflows: { 'w.yml': publishes('./../elsewhere/cache') }, actions: {} }],
    [
      'ACTIONS/CACHE in a publishing job',
      { workflows: { 'w.yml': wf(job(PERMS_OIDC, EXACT_CACHE.replace(/actions\/cache/g, 'ACTIONS/CACHE'))) }, actions: {} },
    ],
  ])('reports %s', (_name, repo) => {
    expect(offenders(analyze(repo))).not.toEqual([]);
  });

  test('accepts a noop composite named ./.github/actions/./noop', () => {
    const repo = { workflows: { 'w.yml': chain(useLocal('./.github/actions/./noop')) }, actions: { '.github/actions/noop': NOOP_ACTION } };
    expect(offenders(analyze(repo))).toEqual([]);
  });

  test.each<[string, Repo, string]>([
    [
      'nested too deep',
      { workflows: { 'w.yml': chain(useLocal('./.github/actions/n0')) }, actions: NESTED },
      'w.yml#pub: uses ./.github/actions/n6, which is nested more than 6 composites deep',
    ],
    [
      'in a cycle',
      { workflows: { 'w.yml': chain(useLocal('./.github/actions/loop')) }, actions: { '.github/actions/loop': composite(useLocal('./.github/actions/loop')) } },
      'w.yml#pub: uses ./.github/actions/loop, which is part of a composite cycle',
    ],
    [
      'outside the repository',
      { workflows: { 'w.yml': publishes('./../elsewhere/cache') }, actions: {} },
      'w.yml#j: uses ./../elsewhere/cache, which cannot be resolved to a local action in the repository',
    ],
  ])('lists a local action %s as unanalysable', (_name, repo, reason) => {
    expect(analyze(repo).unanalysable).toEqual([reason]);
  });

  test.each([
    ['././.github/actions/./x/', '.github/actions/x'],
    ['./tools', 'tools'],
    ['./', '.'],
    ['./a/../../b', undefined],
  ])('normalises %s to %s', (uses, path) => {
    expect(localActionPath(uses)).toBe(path);
  });
});

// Re-check of PR #1527: a root-level action `foo` must not alias
// `.github/actions/foo`; the detector keys actions by their whole path.
describe('issue #1499: local action paths are not aliased', () => {
  const CALLS_ROOT_FOO = composite(useLocal('./foo'));

  test.each([
    ['the .github/actions entry first', { '.github/actions/foo': CACHE_ACTION, foo: NOOP_ACTION }],
    ['the root entry first', { foo: NOOP_ACTION, '.github/actions/foo': CACHE_ACTION }],
  ])('a root-level foo does not hide .github/actions/foo (%s)', (_name, actions) => {
    const f = analyze({
      workflows: { 'w.yml': publishes('./.github/actions/foo') },
      actions: { ...actions, '.github/actions/other': CALLS_ROOT_FOO },
    });
    expect(hasCacheVia(f, 'w.yml#j: .github/actions/foo > ')).toBe(true);
  });

  test('loaded from disk, a root-level foo does not hide .github/actions/foo', () => {
    const f = analyzeOnDisk({
      '.github/workflows/w.yml': publishes('./.github/actions/foo'),
      '.github/actions/foo/action.yml': CACHE_ACTION,
      '.github/actions/other/action.yml': CALLS_ROOT_FOO,
      'foo/action.yml': NOOP_ACTION,
    });
    expect(hasCacheVia(f, 'w.yml#j: .github/actions/foo > ')).toBe(true);
    expect(f.unanalysable).toEqual([]);
  });

  test.each([['./foo'], ['./tools']])('a root-level noop %s is accepted', (uses) => {
    const f = analyzeOnDisk({ '.github/workflows/w.yml': publishes(uses), [`${uses.slice(2)}/action.yml`]: NOOP_ACTION });
    expect(offenders(f)).toEqual([]);
  });

  test.each([['./foo'], ['./tools']])('a root-level %s with a cache step in a publishing job is reported', (uses) => {
    const f = analyzeOnDisk({ '.github/workflows/w.yml': publishes(uses), [`${uses.slice(2)}/action.yml`]: CACHE_ACTION });
    expect(hasCacheVia(f, `w.yml#j: ${uses.slice(2)} > `)).toBe(true);
    expect(f.unanalysable).toEqual([]);
  });

  test.each([
    ['a/x', 'b/x'],
    ['b/x', 'a/x'],
  ])('actions sharing a basename keep their own content (cache in %s)', (cached, noop) => {
    const f = analyzeOnDisk({
      '.github/workflows/w.yml': wf(job(PERMS_OIDC, useLocal('./a/x') + useLocal('./b/x'))),
      [`${cached}/action.yml`]: CACHE_ACTION,
      [`${noop}/action.yml`]: NOOP_ACTION,
    });
    expect(hasCacheVia(f, `w.yml#j: ${cached} > `)).toBe(true);
    expect(hasCacheVia(f, `w.yml#j: ${noop} > `)).toBe(false);
    expect(f.unanalysable).toEqual([]);
  });
});

describe('issue #1499: symlinked local actions', () => {
  const unresolved = (uses: string): string =>
    `w.yml#j: uses ${uses}, which cannot be resolved to a local action in the repository`;

  test('expands a regular action outside .github/actions but not a symlinked directory', () => {
    const f = analyzeOnDisk(
      {
        '.github/workflows/w.yml': publishes('./.github/actions/link'),
        '.github/workflows/a.yml': publishes('./tools/cache'),
        'tools/cache/action.yml': CACHE_ACTION,
        'outside/action.yml': CACHE_ACTION,
      },
      (root) => {
        mkdirSync(join(root, '.github/actions'), { recursive: true });
        symlinkSync(join(root, 'outside'), join(root, '.github/actions/link'));
      },
    );
    expect(hasCacheVia(f, 'a.yml#j: tools/cache > ')).toBe(true);
    expect(f.unanalysable).toEqual([unresolved('./.github/actions/link')]);
  });

  test('a symlinked action.yml does not fall through to a harmless action.yaml', () => {
    const f = analyzeOnDisk({ '.github/workflows/w.yml': publishes('./tools/x'), 'hidden.yml': CACHE_ACTION }, (root) => {
      mkdirSync(join(root, 'tools/x'), { recursive: true });
      symlinkSync(join(root, 'hidden.yml'), join(root, 'tools/x/action.yml'));
      writeFileSync(join(root, 'tools/x/action.yaml'), NOOP_ACTION);
    });
    expect(f.unanalysable).toEqual([unresolved('./tools/x')]);
  });
});
