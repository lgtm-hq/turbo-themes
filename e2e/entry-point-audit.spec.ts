import { expect, test } from './fixtures';
import {
  BYPASSES,
  CODE_ONLY_SAMPLE,
  SAMPLE_ALLOWLIST,
  SAMPLE_REPO,
} from './helpers/entry-point-samples';
import { codeOnly } from './helpers/code-only';
import { auditEntryPoints } from './helpers/entry-points';

/**
 * The entry-point audit's own tests (#1509, #1516): it passes an isolated
 * sample repository and flags every bypass sample. The audit of the real
 * repository is in `third-party-isolation.spec.ts`.
 */
test.describe('Entry-point audit @smoke @a11y', () => {
  test('passes an isolated sample repository', () => {
    expect(auditEntryPoints(new Map(Object.entries(SAMPLE_REPO)), SAMPLE_ALLOWLIST)).toEqual([]);
  });

  for (const bypass of BYPASSES) {
    test(`flags ${bypass.name}`, () => {
      const files = new Map(Object.entries({ ...SAMPLE_REPO, ...bypass.files }));
      const problems = auditEntryPoints(files, { ...SAMPLE_ALLOWLIST, ...bypass.allow });

      for (const file of bypass.flags) {
        expect(problems.some((problem) => problem.startsWith(`${file}:`)), file).toBe(true);
      }
    });
  }

  test('scans the code of the sample file, including interpolations, not its text', () => {
    const code = codeOnly(CODE_ONLY_SAMPLE);

    // Interpolations and code after a regular expression are code.
    expect(code).toContain('newContext');
    expect(code).toContain('connect');
    // Comments, string text and template text are not.
    expect(code).not.toContain('newPage');
    expect(code).not.toContain('launch');
    expect(code.split('\n')).toHaveLength(CODE_ONLY_SAMPLE.split('\n').length);
  });
});
