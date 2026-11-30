// Fixture builders for the cache-safety detector tests: small workflow and
// composite YAML snippets, and a temporary checkout for loader tests.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { analyze } from './analyze';
import { loadRepo } from './repo';
import type { Findings, Repo } from './types';

export const SETUP_ENV = readFileSync(join(__dirname, '../../../.github/actions/setup-env/action.yml'), 'utf8');
const SHA = 'a'.repeat(40);

/**
 * Fixture shorthand: an action key without `/` names a directory under
 * .github/actions, and `./x` names `x` at the repository root. The detector
 * itself only takes whole repository-relative paths.
 */
export const analyzeFixture = (repo: Repo): Findings =>
  analyze({
    ...repo,
    actions: Object.fromEntries(
      Object.entries(repo.actions).map(([k, v]) => [
        k.startsWith('./') ? k.slice(2) : k.includes('/') ? k : `.github/actions/${k}`,
        v,
      ]),
    ),
  });

/** All offender lists flattened, for "reported somewhere" assertions. */
export const offenders = (f: Findings): string[] => [
  ...f.nodeModules,
  ...f.prefixRestore,
  ...f.publishingCache,
  ...f.unanalysable,
];

export const wf = (body: string, head = ''): string => `name: Fixture\non: push\n${head}jobs:\n${body}`;

/** One job, `j`, with the given permissions block and steps. */
export const job = (perms: string, steps: string): string => `  j:\n    runs-on: ubuntu-latest\n${perms}    steps:\n${steps}`;

export const PERMS_READ = '    permissions:\n      contents: read\n';
export const PERMS_OIDC = '    permissions:\n      contents: read\n      id-token: write\n';

export const step = (uses: string, withBlock: Record<string, string> = {}): string => {
  const w = Object.entries(withBlock);
  return (
    `      - name: ${uses}\n        uses: ${uses}@${SHA} # v1.0.0\n` +
    (w.length ? `        with:\n${w.map(([k, v]) => `          ${k}: ${v}\n`).join('')}` : '')
  );
};

export const PREFIX_CACHE = step('actions/cache', { path: '~/.bun/install/cache', key: 'k-1', 'restore-keys': 'k-' });
export const EXACT_CACHE = step('actions/cache', { path: '~/.bun/install/cache', key: 'k-1' });
export const RUN = (cmd: string): string => `      - run: echo "${cmd}"\n`;
export const useLocal = (path: string): string => `      - uses: ${path}\n`;

/** A composite action running the given workflow-indented steps. */
export const composite = (steps: string): string =>
  `name: s\nruns:\n  using: composite\n  steps:\n${steps.replace(/^ {6}/gm, '    ')}`;
export const NOOP_ACTION = composite(RUN('hi'));
export const CACHE_ACTION = composite(EXACT_CACHE);

/**
 * Two jobs: `build` restores an exact-key cache and holds no credential;
 * `pub` holds id-token: write, needs `build` and runs `pubSteps`.
 */
export const chain = (pubSteps: string, pubExtra = ''): string =>
  wf(
    `  build:\n    runs-on: ubuntu-latest\n${PERMS_READ}    steps:\n${EXACT_CACHE}` +
      `  pub:\n    runs-on: ubuntu-latest\n    needs: build\n${pubExtra}${PERMS_OIDC}    steps:\n${pubSteps}`,
  );

/**
 * Analyse a temporary checkout holding `files` (repository path -> text),
 * after `setup` adds anything files cannot express, such as symlinks.
 */
export function analyzeOnDisk(files: Record<string, string>, setup: (root: string) => void = () => {}): Findings {
  const root = mkdtempSync(join(tmpdir(), 'ci-cache-safety-'));
  try {
    mkdirSync(join(root, '.github/workflows'), { recursive: true });
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    setup(root);
    return analyze(loadRepo(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
