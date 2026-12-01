/**
 * Integration tests for scripts/codegen/generate-metadata.mjs freshness.
 *
 * They edit generated files on purpose, so they run on a committed copy of
 * the tracked files, never on the working tree: other tests copy or read
 * the working tree in parallel (test/release-version-update-hook.test.ts
 * builds from such a copy) and must not see an edit made here.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { git, gitEnv, removeTempDir } from '../helpers/temp-git';
import { copyTrackedFiles } from '../helpers/tracked-copy';

const REPO_ROOT = join(import.meta.dirname, '..', '..');
const GENERATOR = join('scripts', 'codegen', 'generate-metadata.mjs');
const VERIFY = join('scripts', 'ci', 'verify-generated-tokens.sh');
const CORE_META = join('packages', 'core', 'src', 'themes', 'generated', 'metadata.ts');
const SELECTOR_MAPS = join('packages', 'theme-selector', 'src', 'generated', 'theme-maps.ts');

const env = gitEnv();
let copy: string;

const read = (path: string): string => readFileSync(join(copy, path), 'utf-8');
const run = (command: string, args: string[]) => spawnSync(command, args, { cwd: copy, env, encoding: 'utf-8', timeout: 30_000 });

beforeAll(() => {
  copy = join(mkdtempSync(join(tmpdir(), 'metadata-freshness-')), 'repo');
  copyTrackedFiles(REPO_ROOT, copy);
  git(copy, ['init', '-q', '-b', 'main']);
  git(copy, ['add', '-A', '-f']);
  git(copy, ['commit', '-q', '--no-verify', '-m', 'copy']);
}, 60_000);

afterAll(() => {
  if (copy) removeTempDir(dirname(copy));
});

describe('generate-metadata.mjs', () => {
  it('is deterministic — re-running leaves committed outputs unchanged', () => {
    const beforeCore = read(CORE_META);
    const beforeSelector = read(SELECTOR_MAPS);

    const result = run('bun', [GENERATOR]);
    expect(result.status, result.stderr || result.stdout).toBe(0);

    expect(read(CORE_META)).toBe(beforeCore);
    expect(read(SELECTOR_MAPS)).toBe(beforeSelector);
  });

  it('regenerating restores manually edited metadata', () => {
    const original = read(CORE_META);
    try {
      writeFileSync(join(copy, CORE_META), `${original}\n// manual edit should be overwritten\n`);
      expect(read(CORE_META)).not.toBe(original);

      const result = run('bun', [GENERATOR]);
      expect(result.status, result.stderr || result.stdout).toBe(0);
      expect(read(CORE_META)).toBe(original);
    } finally {
      // Later tests expect the committed metadata, whatever happened here.
      writeFileSync(join(copy, CORE_META), original);
    }
  });

  it('verify-generated-tokens.sh passes on committed metadata and fails on an edit', () => {
    expect(run('bash', [VERIFY]).status).toBe(0);
    const original = read(CORE_META);
    writeFileSync(join(copy, CORE_META), `${original}\n// stale\n`);
    const dirty = run('bash', [VERIFY]);
    expect(dirty.status).not.toBe(0);
    expect(dirty.stderr + dirty.stdout).toMatch(/uncommitted|Generated tokens/i);
  }, 30_000);
});
