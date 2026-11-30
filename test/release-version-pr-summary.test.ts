import { describe, expect, test } from 'vitest';
import {
  NEXT,
  readSandbox,
  runScript,
  sandbox,
  SUITE,
  SUMMARY,
  useReleaseSandbox,
  write,
} from './helpers/release-sandbox';

// generate-version-pr-summary.sh: the job summary for each outcome (#1227).
useReleaseSandbox();

describe('generate-version-pr-summary.sh revalidation states', SUITE, () => {
  function summary(env: Record<string, string>): string {
    write(sandbox, 'step_summary', '');
    const result = runScript(SUMMARY, sandbox, { BUMP_NEEDED: 'true', NEXT_VERSION: NEXT, ...env });
    expect(result.status, result.stderr).toBe(0);
    return readSandbox('step_summary');
  }

  test('reports a revalidation no-op with its reason and detail', () => {
    const text = summary({
      PUBLISH: 'false',
      REVALIDATE_REASON: 'already-tagged',
      REVALIDATE_DETAIL: 'tagged',
      REVALIDATE_BENIGN: 'true',
    });
    expect(text).toContain('**No-op (already-tagged)**');
    expect(text).toContain('tagged');
    expect(text).not.toContain('created/updated');
  });

  test('a failed push whose retry revalidation found main stale is a push failure, not a no-op', () => {
    const text = summary({
      PUSH_FAILED: 'true',
      PUBLISH: 'false',
      REVALIDATE_REASON: 'stale-base',
      REVALIDATE_DETAIL: 'main moved',
      REVALIDATE_BENIGN: 'false',
    });
    expect(text).toContain('❌ **Push failed**');
    expect(text).toContain('revalidation reported stale-base');
    expect(text).not.toContain('No-op');
  });

  test('a non-benign publish=false is reported as a failure', () => {
    const text = summary({ PUBLISH: 'false', REVALIDATE_REASON: 'release-ambiguous', REVALIDATE_BENIGN: 'false' });
    expect(text).toContain('❌ **Not published (release-ambiguous)**');
    expect(text).not.toContain('No-op');
  });

  test('a closed duplicate wins over a benign no-op', () => {
    const text = summary({
      PUBLISH: 'false',
      REVALIDATE_REASON: 'equivalent-pr-open',
      REVALIDATE_BENIGN: 'true',
      PUBLISHED_CLOSED: 'true',
      PUBLISHED_DETAIL: 'closed it',
    });
    expect(text).toContain('**Closed duplicate**');
    expect(text).not.toContain('No-op');
  });

  test('reports main-unstable as a failure, not a no-op', () => {
    const text = summary({ PUBLISH: 'false', REVALIDATE_REASON: 'main-unstable', REVALIDATE_DETAIL: 'kept moving' });
    expect(text).toContain('❌ **Not published (main-unstable)**');
    expect(text).not.toContain('No-op');
  });

  test('reports a closed duplicate, also when revalidation was a no-op', () => {
    expect(summary({ PUBLISH: 'true', PUBLISHED_CLOSED: 'true', PUBLISHED_DETAIL: 'closed it' })).toContain(
      '**Closed duplicate**',
    );
    const text = summary({
      PUBLISH: 'false',
      REVALIDATE_REASON: 'equivalent-pr-open',
      PUBLISHED_CLOSED: 'true',
      PUBLISHED_DETAIL: 'closed it',
    });
    expect(text).toContain('**Closed duplicate**');
    expect(text).toContain('closed it');
    expect(text).not.toContain('No-op');
  });

  test('reports a stale PR and a PR that is not ours', () => {
    expect(summary({ PUBLISH: 'true', PUBLISHED_STALE: 'true', PUBLISHED_DETAIL: 'moved' })).toContain(
      'Stale, auto-merge off',
    );
    expect(summary({ PUBLISH: 'true', PUBLISHED_OWN: 'false', PUBLISHED_DETAIL: 'foreign' })).toContain(
      "Not this workflow's PR",
    );
  });

  test('reports a failed check instead of a created PR', () => {
    const text = summary({ PUBLISH: 'true', CHECK_FAILED: 'true' });
    expect(text).toContain('❌ **Check failed**');
    expect(text).not.toContain('✅ Version PR created/updated');
  });

  test('a failed check does not hide a decision the check did report', () => {
    const text = summary({
      PUBLISH: 'false',
      REVALIDATE_REASON: 'stale-base',
      REVALIDATE_BENIGN: 'false',
      CHECK_FAILED: 'true',
    });
    expect(text).toContain('❌ **Not published (stale-base)**');
    expect(text).not.toContain('Check failed');
  });

  test('mentions recomputation and keeps the ordinary message', () => {
    const text = summary({ PUBLISH: 'true', ATTEMPTS: '2' });
    expect(text).toContain(`✅ Version PR created/updated for v${NEXT}`);
    expect(text).toContain('computed 2 times');
  });
});
