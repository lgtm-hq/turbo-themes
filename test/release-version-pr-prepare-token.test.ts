import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  ghLog,
  outputs,
  PREPARE,
  prepare,
  readSandbox,
  runner,
  runScript,
  sandbox,
  SUITE,
  useReleaseSandbox,
  write,
} from './helpers/release-sandbox';
import { loadVersionPrWorkflow } from './helpers/release-workflow';

// Token isolation for the build step (#1227): the sandbox itself and
// prepare-version-pr.sh must never expose a token to build code.
useReleaseSandbox();

describe('test isolation', SUITE, () => {
  test('inherited variables the scripts read never reach a child process', () => {
    const planted: Record<string, string> = {
      RELEASE_REMOTE: 'https://github.com/lgtm-hq/turbo-themes.git',
      RELEASE_GH_TOKEN: 'planted-release-token',
      GH_TOKEN: 'planted-gh-token',
      GITHUB_TOKEN: 'planted-github-token',
      BASH_ENV: '/nonexistent/evil.sh',
      GIT_DIR: '/nonexistent/.git',
      EXPECTED_BASE_SHA: 'f'.repeat(40),
    };
    const saved: Record<string, string | undefined> = {};
    for (const key of Object.keys(planted)) saved[key] = process.env[key];
    const dump = join(sandbox, 'dump-env.sh');
    writeFileSync(dump, 'env >"${LOGS}/child-env.log"\n');
    try {
      Object.assign(process.env, planted);
      expect(runScript(dump, sandbox).status).toBe(0);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    const childEnv = readSandbox('logs/child-env.log');
    expect(childEnv).toContain('GITHUB_REPOSITORY=example/repo');
    for (const [key, value] of Object.entries(planted)) {
      expect(childEnv, key).not.toMatch(new RegExp(`^${key}=`, 'm'));
      expect(childEnv, key).not.toContain(value);
    }
    for (const key of Object.keys(planted)) expect(process.env[key], key).toBe(saved[key]);
  });
});

describe('prepare-version-pr.sh', SUITE, () => {
  /** The env block the workflow gives the prepare step, with planted secrets. */
  function workflowPrepareEnv(planted: { RELEASE_GH_TOKEN: string }): Record<string, string> {
    const prepareStep = loadVersionPrWorkflow().steps.find((st) => st.id === 'version');
    const resolved: Record<string, string> = {};
    for (const [key, value] of Object.entries(prepareStep?.env ?? {})) {
      resolved[key] = /steps\.app-token|secrets\.|github\.token/.test(String(value))
        ? planted.RELEASE_GH_TOKEN
        : String(value);
    }
    return resolved;
  }

  const PLANTED = {
    RELEASE_GH_TOKEN: 'planted-release-token-1227',
    GH_TOKEN: 'planted-gh-token-1227',
    GITHUB_TOKEN: 'planted-github-token-1227',
  };

  function plant(): Record<string, string> {
    write(sandbox, 'planted.txt', Object.entries(PLANTED).map(([k, v]) => `${k} ${v}`).join('\n') + '\n');
    return { PLANTED_FILE: join(sandbox, 'planted.txt'), STOP_PID: String(process.pid) };
  }

  function ancestry(name: string): { scanned: number; found: string[] } {
    const lines = readSandbox(`logs/ancestry-${name}.log`).trim().split('\n').filter(Boolean);
    return {
      scanned: lines.filter((line) => line.startsWith('scanned ')).length,
      found: lines.filter((line) => line.startsWith('FOUND ')),
    };
  }

  test('no token anywhere in the ancestry or environment of compute, regenerate or install', () => {
    const stepEnv = workflowPrepareEnv(PLANTED);

    const result = prepare({ ...stepEnv, ...plant(), ADVANCE_TIMES: '1', ADVANCE_LOCK: '1' });

    expect(result.status, result.stderr).toBe(0);
    expect(readSandbox('logs/install.log')).toBe('installed\n');
    for (const name of ['compute', 'regenerate', 'install']) {
      const scan = ancestry(name);
      // stub, bash -c, prepare-version-pr.sh: the walk really went up.
      expect(scan.scanned, name).toBeGreaterThanOrEqual(3);
      expect(scan.found, name).toEqual([]);
      const env = readSandbox(`logs/env-${name}.log`);
      for (const [key, value] of Object.entries(PLANTED)) {
        expect(env, `${name} ${key}`).not.toMatch(new RegExp(`^${key}=`, 'm'));
        expect(env, `${name} ${key}`).not.toContain(value);
      }
    }
  });

  test('the ancestry scan does find a token that an ancestor still holds', () => {
    // Positive control: an ancestor holds the token and strips it only for
    // its child. Unsetting is not enough; the scan must catch it.
    const wrapper = join(sandbox, 'leaky-step.sh');
    writeFileSync(wrapper, `env -u RELEASE_GH_TOKEN bash ${JSON.stringify(PREPARE)}\n`);

    const result = runScript(wrapper, runner, {
      COMPUTE_CMD: 'stub-compute',
      REGENERATE_CMD: 'stub-regenerate',
      INSTALL_CMD: 'stub-install',
      RELEASE_GH_TOKEN: PLANTED.RELEASE_GH_TOKEN,
      ...plant(),
    });

    expect(result.status, result.stderr).toBe(0);
    expect(ancestry('compute').found.join('\n')).toContain('RELEASE_GH_TOKEN');
  });

  test('refuses to run with a token in its environment', () => {
    for (const key of Object.keys(PLANTED)) {
      const result = prepare({ [key]: 'x' });
      expect(result.status, key).toBe(1);
      expect(result.stderr, key).toContain(`${key} is set`);
    }
    expect(readSandbox('logs/compute.log')).toBe('');
  });

  test('makes no gh call; its git reads carry no credentials', () => {
    const result = prepare({ ADVANCE_TIMES: '1' });

    expect(result.status, result.stderr).toBe(0);
    expect(ghLog()).toBe('');
    expect(outputs()).toMatchObject({ publish: 'true', reason: 'ready' });
    expect(outputs().candidate_tree).toMatch(/^[0-9a-f]{40}$/);
  });
});
