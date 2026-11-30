import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';

// Issue #1506: uv and setup-uv reach for the Astral mirror
// (releases.astral.sh) in three places: the version manifest, the uv binary
// and Python downloads. Most jobs block that host, and a blocked attempt
// that times out instead of being refused stalls setup until the job hits
// its timeout. Nothing in this repository's setup may contact the mirror.

const ROOT = join(__dirname, '..');
const MIRROR_HOST = 'releases.astral.sh';

type Step = { uses?: string; run?: string; with?: Record<string, unknown> };
type Job = { steps?: Step[] };
type Doc = { jobs?: Record<string, Job>; runs?: { steps?: Step[] } };

/**
 * Lists files under a directory whose names match a pattern.
 *
 * @param dir - Directory to scan.
 * @param pattern - File name pattern.
 * @returns Absolute file paths.
 */
function files(dir: string, pattern: RegExp): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path, pattern);
    return pattern.test(name) ? [path] : [];
  });
}

/**
 * Collects every step of every workflow and composite action.
 *
 * @returns One entry per step with the file it is in.
 */
function allSteps(): { file: string; step: Step }[] {
  return files(join(ROOT, '.github'), /\.ya?ml$/).flatMap((path) => {
    const doc = (load(readFileSync(path, 'utf8')) ?? {}) as Doc;
    const steps = [
      ...(doc.runs?.steps ?? []),
      ...Object.values(doc.jobs ?? {}).flatMap((job) => job.steps ?? []),
    ];
    return steps.map((step) => ({ file: relative(ROOT, path), step }));
  });
}

describe('setup never contacts the Astral mirror', () => {
  const setupUv = allSteps().filter(({ step }) => step.uses?.startsWith('astral-sh/setup-uv@'));

  test('the repository has at least one setup-uv step to check', () => {
    expect(setupUv.length).toBeGreaterThan(0);
  });

  test.each(setupUv.map((entry) => [entry.file, entry.step] as const))(
    '%s: setup-uv takes the binary from GitHub',
    (_file, step) => {
      expect(String(step.with?.['download-from-astral-mirror'])).toBe('false');
    }
  );

  test.each(setupUv.map((entry) => [entry.file, entry.step] as const))(
    '%s: setup-uv takes the version manifest from GitHub',
    (_file, step) => {
      const manifest = String(step.with?.['manifest-file'] ?? '');

      expect(manifest).toMatch(/^https:\/\/raw\.githubusercontent\.com\//);
    }
  );

  test('every script that runs `uv python install` points uv at GitHub', () => {
    const scripts = files(join(ROOT, 'scripts'), /\.sh$/)
      .map((path) => ({ file: relative(ROOT, path), text: readFileSync(path, 'utf8') }))
      .filter(({ text }) => /\buv python install\b/.test(text));
    const inline = allSteps().filter(({ step }) => /\buv python install\b/.test(step.run ?? ''));

    // Shell logic lives in scripts, so an inline install would bypass this.
    expect(inline.map(({ file }) => file)).toEqual([]);
    expect(scripts.length).toBeGreaterThan(0);
    for (const { file, text } of scripts) {
      expect(
        text,
        `${file} must set UV_PYTHON_INSTALL_MIRROR to a github.com URL before installing`
      ).toMatch(/UV_PYTHON_INSTALL_MIRROR=.*https:\/\/github\.com\//);
    }
  });

  test('no setup file names the mirror host as a download source', () => {
    const offenders = [
      ...files(join(ROOT, '.github', 'actions'), /\.ya?ml$/),
      ...files(join(ROOT, 'scripts', 'ci'), /\.sh$/),
    ]
      .map((path) => ({ file: relative(ROOT, path), text: readFileSync(path, 'utf8') }))
      .filter(({ text }) =>
        text
          .split('\n')
          .some((line) => line.includes(MIRROR_HOST) && !line.trimStart().startsWith('#'))
      )
      .map(({ file }) => file);

    expect(offenders).toEqual([]);
  });
});
