import { describe, expect, test } from 'vitest';
import { analyze } from './helpers/ci-cache-safety/analyze';
import { EXACT_CACHE, job, offenders, PERMS_READ, RUN, wf } from './helpers/ci-cache-safety/fixtures';

// Issue #1499 (Lintro review on PR #1527): a secret read in any form makes a
// job hold a credential. Secrets are read through the same expression
// scanner as `needs`. A read-only job with an exact-key cache is safe only
// while it reads no secret other than its own GITHUB_TOKEN.

const readOnlyWith = (steps: string): string => wf(job(PERMS_READ, EXACT_CACHE + steps));

describe('issue #1499: reading secrets', () => {
  test.each([
    ["secrets['NPM_TOKEN']", RUN("${{ secrets['NPM_TOKEN'] }}")],
    ['SECRETS.NPM_TOKEN', RUN('${{ SECRETS.NPM_TOKEN }}')],
    ['toJSON(secrets)', RUN('${{ toJSON(secrets) }}')],
    ['secrets.*', RUN('${{ join(secrets.*) }}')],
    ['secrets[matrix.name]', RUN('${{ secrets[matrix.name] }}')],
  ])('a read-only job reading %s holds a credential', (_name, steps) => {
    const f = analyze({ workflows: { 'w.yml': readOnlyWith(steps) }, actions: {} });
    expect(f.credentialJobs).toEqual(['w.yml#j']);
    expect(offenders(f)).not.toEqual([]);
  });

  test.each([
    ['toJSON(secrets)', RUN('${{ toJSON(secrets) }}'), 'w.yml#j: reads secrets through ${{ toJSON(secrets) }}'],
    ['secrets[matrix.name]', RUN('${{ secrets[matrix.name] }}'), 'w.yml#j: reads secrets through ${{ secrets[matrix.name] }}'],
  ])('lists a read of %s, which names no secret, as unanalysable', (_name, steps, reason) => {
    expect(analyze({ workflows: { 'w.yml': readOnlyWith(steps) }, actions: {} }).unanalysable).toEqual([reason]);
  });

  test('an expression with no closing braces is reported as undelimited, not as a secret read', () => {
    const f = analyze({ workflows: { 'w.yml': readOnlyWith('      - run: ${{ github.sha\n') }, actions: {} });
    expect(f.unanalysable).toEqual(['w.yml#j: cannot find the closing }} of ${{ github.sha']);
    // Whether it reads a secret cannot be told, so the job still counts as holding one.
    expect(f.credentialJobs).toEqual(['w.yml#j']);
  });

  test('a reusable-workflow call with secrets: inherit holds a credential and is listed', () => {
    const text = wf('  j:\n    uses: ./.github/workflows/called.yml\n    permissions:\n      contents: read\n    secrets: inherit\n');
    const f = analyze({ workflows: { 'w.yml': text }, actions: {} });
    expect(f.credentialJobs).toEqual(['w.yml#j']);
    expect(f.unanalysable).toEqual(['w.yml#j: reads secrets through secrets: inherit']);
  });

  test.each([
    ['plain run: text', '      - run: echo secrets.NPM_TOKEN\n'],
    ['a quoted string literal', RUN("${{ format('secrets.NPM_TOKEN {0}', 'x') }}")],
    ['the job token', RUN('${{ secrets.GITHUB_TOKEN }}')],
  ])('a read-only job naming secrets only in %s holds no credential', (_name, steps) => {
    const f = analyze({ workflows: { 'w.yml': readOnlyWith(steps) }, actions: {} });
    expect(f.credentialJobs).toEqual([]);
    expect(offenders(f)).toEqual([]);
  });
});
