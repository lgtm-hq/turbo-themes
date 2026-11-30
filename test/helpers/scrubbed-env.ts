/**
 * The environment for running repository scripts from tests. Only these
 * variables are inherited. Everything else is dropped: git exports GIT_DIR,
 * GIT_INDEX_FILE and friends to hooks (the pre-commit hook runs this suite),
 * and the scripts read GH_TOKEN, GITHUB_OUTPUT, BASH_ENV and more. Inherited,
 * any of them could point a test at a real repository or a real output file.
 */
const INHERITED = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'] as const;

export function scrubbedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of INHERITED) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}
