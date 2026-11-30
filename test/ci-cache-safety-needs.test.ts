import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';
import { analyze } from './helpers/ci-cache-safety/analyze';
import { needsReferences, wrappedExpressions } from './helpers/ci-cache-safety/expressions';
import {
  analyzeFixture,
  chain,
  composite,
  EXACT_CACHE,
  job,
  NOOP_ACTION,
  offenders,
  RUN,
  step,
  wf,
} from './helpers/ci-cache-safety/fixtures';
import type { Repo } from './helpers/ci-cache-safety/types';

// Issue #1499: a cached build job feeding a publishing job through `needs`,
// written in forms the first tracer did not follow, and jobs left on the
// repository default token. `chain` builds a cached `build` job and a
// publishing `pub` job that needs it.

/** The four bypass shapes the issue names. */
const bypasses: Array<[string, Repo]> = [
  [
    'a publishing job downloading the build artifact inside a local composite',
    {
      workflows: { 'w.yml': chain('      - uses: ./.github/actions/fetch\n') },
      actions: { fetch: composite(step('actions/download-artifact', { name: 'dist' })) },
    },
  ],
  ["a publishing job reading needs['build'].outputs.file", { workflows: { 'w.yml': chain(RUN("${{ needs['build'].outputs.file }}")) }, actions: {} }],
  ['a publishing job reading toJSON(needs)', { workflows: { 'w.yml': chain(RUN('${{ toJSON(needs) }}')) }, actions: {} }],
  ['a job with no permissions at any level and an exact-key cache', { workflows: { 'w.yml': wf(job('', EXACT_CACHE)) }, actions: {} }],
];

/** Forms the detector cannot name a job from, or that review round 1 found, read conservatively. */
const conservative: Array<[string, Repo]> = [
  ['a publishing job reading needs[matrix.dep]', { workflows: { 'w.yml': chain(RUN('${{ needs[matrix.dep].outputs.file }}')) }, actions: {} }],
  ['a publishing job reading needs.*', { workflows: { 'w.yml': chain(RUN('${{ join(needs.*.outputs.file) }}')) }, actions: {} }],
  [
    'a publishing job reading NEEDS.BUILD.outputs in a bare if:',
    { workflows: { 'w.yml': chain("      - if: NEEDS.BUILD.outputs.ok == 'true'\n        run: echo x\n") }, actions: {} },
  ],
  ['a publishing job calling a local action that cannot be expanded', { workflows: { 'w.yml': chain('      - uses: ./tools/fetch\n') }, actions: {} }],
  [
    "a needs read after '}}' inside a string literal",
    { workflows: { 'w.yml': chain(RUN("${{ format('}}{0}', needs.build.outputs.file) }}")) }, actions: {} },
  ],
  ["toJSON(needs) after '}}' inside a string literal", { workflows: { 'w.yml': chain(RUN("${{ format('}}', toJSON(needs)) }}")) }, actions: {} }],
  ['an expression with no closing braces', { workflows: { 'w.yml': chain(RUN('${{ needs.build.outputs.file')) }, actions: {} }],
  [
    'Actions/Download-Artifact feeding a publishing job',
    { workflows: { 'w.yml': chain(step('Actions/Download-Artifact', { name: 'dist' })) }, actions: {} },
  ],
];

const unsafePermissions: Array<[string, Repo]> = [
  [
    'a job whose permissions are an expression',
    { workflows: { 'w.yml': wf(job('    permissions: ${{ fromJSON(vars.PERMS) }}\n', EXACT_CACHE)) }, actions: {} },
  ],
];

const safe: Array<[string, Repo]> = [
  [
    'a publishing job that needs a cached job only for ordering',
    {
      workflows: {
        'w.yml': chain(RUN("${{ needs.build.result }} ${{ format('needs.build.outputs.{0}', 'x') }}"), "    if: needs.build.result == 'success'\n"),
      },
      actions: {},
    },
  ],
  [
    'a publishing job calling a local composite that downloads nothing',
    { workflows: { 'w.yml': chain('      - uses: ./.github/actions/noop\n') }, actions: { noop: NOOP_ACTION } },
  ],
  ["a publishing job that reads only needs['build'].result", { workflows: { 'w.yml': chain(RUN("${{ needs['build'].result }}")) }, actions: {} }],
  [
    'a publishing job that reads only needs.*.result',
    { workflows: { 'w.yml': chain(RUN("${{ contains(needs.*.result, 'failure') }}")) }, actions: {} },
  ],
  [
    'a job with workflow-level read permissions and an exact-key cache',
    { workflows: { 'w.yml': wf(job('', EXACT_CACHE), 'permissions:\n  contents: read\n') }, actions: {} },
  ],
];

const reportsCachedBuild = (repo: Repo): boolean => {
  const f = analyzeFixture(repo);
  return f.publishingJobs.includes('w.yml#build') && f.publishingCache.some((s) => s.startsWith('w.yml#build:'));
};

describe('issue #1499: tracing a cached job into a publishing job', () => {
  test.each([...bypasses, ...conservative, ...unsafePermissions])('reports %s', (_name, repo) => {
    expect(offenders(analyzeFixture(repo))).not.toEqual([]);
  });

  test.each([...bypasses.slice(0, 3), ...conservative])('reports the cached build job itself for %s', (_name, repo) => {
    expect(reportsCachedBuild(repo)).toBe(true);
  });

  test.each(safe)('accepts %s', (_name, repo) => {
    expect(offenders(analyzeFixture(repo))).toEqual([]);
  });

  test.each([
    ['toJSON(needs)', bypasses[2][1], ['w.yml#pub: ${{ toJSON(needs) }}']],
    ['an unexpandable local action', conservative[3][1], ['w.yml#pub: uses ./tools/fetch, which cannot be resolved to a local action in the repository']],
    ["needs['build']", bypasses[1][1], []],
  ])('lists %s as unanalysable only when it names no job', (_name, repo, expected) => {
    expect(analyzeFixture(repo).unanalysable).toEqual(expected);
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
    const parsed: unknown = load(text);
    expect(JSON.stringify(parsed).includes('needs.build.outputs'), 'main caught this shape').toBe(true);
    expect(reportsCachedBuild({ workflows: { 'w.yml': text }, actions: {} })).toBe(true);
  });
});

describe('issue #1499: jobs without explicit permissions', () => {
  test.each([
    ['no permissions key', wf(job('', EXACT_CACHE))],
    ['a bare permissions: key at both levels', wf(job('    permissions:\n', EXACT_CACHE), 'permissions:\n')],
  ])('%s is listed and treated as publishing', (_name, text) => {
    const f = analyze({ workflows: { 'w.yml': text }, actions: {} });
    expect(f.defaultPermissions).toEqual(['w.yml#j']);
    expect(f.publishingJobs).toEqual(['w.yml#j']);
  });
});

describe('issue #1499: reading expressions', () => {
  const refs = (expr: string) => needsReferences({ steps: [{ run: expr }] });

  test.each([
    ['dot, bracket and bare forms', "${{ needs.a.outputs.x }} ${{ needs['B-1'].outputs.y }} ${{ needs.c }}", ['a', 'b-1', 'c']],
    ['a bracket property after the job', "${{ needs['a'].outputs }} ${{ needs.a.result-x }}", ['a']],
    ['result-only reads', "${{ needs['a'].result }} ${{ needs.*.result }} ${{ needs.a.RESULT }} ${{ needs.a.result }}", []],
    ['a name inside a string literal', "${{ format('{0}', 'needs.a.outputs') }}", []],
    ['text outside an expression', 'needs.a.outputs.x outside an expression', []],
  ])('names the jobs read by %s', (_name, text, ids) => {
    expect([...refs(text).ids].sort()).toEqual(ids);
    expect(refs(text).dynamic).toEqual([]);
  });

  test('reads a bare if: as an expression', () => {
    expect([...needsReferences({ if: 'needs.a.outputs.ok' }).ids]).toEqual(['a']);
  });

  test.each([['${{ toJSON(needs) }}'], ['${{ needs.*.outputs.x }}']])('treats %s as naming no job', (text) => {
    expect(refs(text).dynamic).toEqual([text]);
  });

  test('ends an expression at the first }} outside a string literal', () => {
    expect(wrappedExpressions("a ${{ format('}}{0}', x) }} b ${{ 'it''s }}' }}")).toEqual([
      { text: " format('}}{0}', x) ", terminated: true },
      { text: " 'it''s }}' ", terminated: true },
    ]);
    expect(wrappedExpressions('${{ x')).toEqual([{ text: ' x', terminated: false }]);
  });
});
