// Guards the Stylelint 18 migration (#1333): the repository configuration must
// load without unknown rules or invalid options, keep authored stylesheets in
// scope, and still reject meaningful invalid CSS and Sass.
import { resolve } from 'node:path';
import stylelint from 'stylelint';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const configFile = resolve(root, '.stylelintrc.json');

async function lintCode(code: string, codeFilename: string) {
  const { results } = await stylelint.lint({ code, codeFilename: resolve(root, codeFilename), configFile });
  expect(results).toHaveLength(1);
  return results[0];
}

function rulesOf(result: Awaited<ReturnType<typeof lintCode>>): string[] {
  return result.warnings.filter((warning) => warning.severity === 'error').map((warning) => warning.rule);
}

describe('stylelint configuration', () => {
  it.each([
    ['packages/css/src/components/fixture.css', 'a {\n  color: var(--turbo-text);\n}\n'],
    ['src/scss/fixture.scss', '$gap: 1rem;\n\n.card {\n  padding: $gap;\n}\n'],
  ])('loads for %s without unknown rules or invalid options', async (file, code) => {
    const result = await lintCode(code, file);
    expect(result.invalidOptionWarnings).toEqual([]);
    expect(result.deprecations).toEqual([]);
    expect(result.warnings.map((warning) => warning.text)).toEqual([]);
  });

  it('accepts the Tailwind directives it names explicitly', async () => {
    const result = await lintCode('@tailwind base;\n\n@layer components {\n  .btn {\n    color: var(--turbo-text);\n  }\n}\n', 'examples/tailwind/src/fixture.css');
    expect(rulesOf(result)).toEqual([]);
  });

  it.each([
    ['an invalid math expression', 'a {\n  top: calc(1px + 2);\n}\n', 'value-no-invalid'],
    ['an unknown property', 'a {\n  colr: red;\n}\n', 'property-no-unknown'],
    ['an unknown at-rule', '@frobnicate {\n  a {\n    color: red;\n  }\n}\n', 'at-rule-no-unknown'],
    ['an unknown pseudo-class', 'a:hovr {\n  color: red;\n}\n', 'selector-pseudo-class-no-unknown'],
    ['an ID selector outside the legacy overrides', '#main {\n  color: red;\n}\n', 'selector-max-id'],
  ])('rejects %s in authored CSS', async (_label, code, rule) => {
    const result = await lintCode(code, 'packages/css/src/components/fixture.css');
    expect(result.errored).toBe(true);
    expect(rulesOf(result)).toContain(rule);
  });

  it.each([
    ['an unknown property', '.card {\n  colr: red;\n}\n', 'property-no-unknown'],
    ['an unknown Sass at-rule', '@frobnicate foo;\n', 'scss/at-rule-no-unknown'],
  ])('rejects %s in authored Sass', async (_label, code, rule) => {
    const result = await lintCode(code, 'src/scss/fixture.scss');
    expect(result.errored).toBe(true);
    expect(rulesOf(result)).toContain(rule);
  });

  it('keeps authored stylesheets in scope and generated output out of it', async () => {
    const authored = [
      'packages/css/src/components/buttons.css',
      'src/scss/main.scss',
      'src/scss/custom/_overrides.scss',
      'examples/tailwind/src/input.css',
      'apps/site/src/styles/noir.css',
    ];
    const { results } = await stylelint.lint({
      files: authored.map((file) => resolve(root, file)),
      configFile,
      ignorePath: resolve(root, '.stylelintignore'),
    });
    const linted = results
      .map((result) => [result.source?.replace(`${root}/`, ''), result.ignored ?? false] as const)
      .sort(([a], [b]) => String(a).localeCompare(String(b)));
    expect(linted).toEqual([...authored].sort().map((file) => [file, false]));

    for (const generated of ['src/scss/_themes.scss', 'assets/css/themes/fixture.css']) {
      const { results: ignored } = await stylelint.lint({
        code: 'a { colr: red; }',
        codeFilename: resolve(root, generated),
        configFile,
        ignorePath: resolve(root, '.stylelintignore'),
      });
      // Stylelint returns no result at all for code whose filename is ignored.
      expect(ignored, generated).toEqual([]);
    }
  });
});
