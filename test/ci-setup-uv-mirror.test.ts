import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';

// Issue #1506: setup-uv tries the Astral download mirror first. Most jobs
// block that host, and a blocked attempt that times out instead of being
// refused stalls setup until the job hits its timeout. Every setup-uv step
// must either skip the mirror or run where the mirror host is allowed.

const ROOT = join(__dirname, '..');
const MIRROR_HOST = 'releases.astral.sh';

type Step = { uses?: string; with?: Record<string, unknown> };
type Job = { steps?: Step[] };
type Doc = { jobs?: Record<string, Job>; runs?: { steps?: Step[] } };

/**
 * Lists workflow and composite action YAML files under `.github`.
 *
 * @param dir - Directory to scan.
 * @returns Absolute file paths.
 */
function yamlFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return yamlFiles(path);
    return /\.ya?ml$/.test(name) ? [path] : [];
  });
}

/**
 * Finds every setup-uv step with the file it is in.
 *
 * @returns One entry per setup-uv step.
 */
function setupUvSteps(): { file: string; text: string; step: Step }[] {
  return yamlFiles(join(ROOT, '.github')).flatMap((path) => {
    const text = readFileSync(path, 'utf8');
    const doc = (load(text) ?? {}) as Doc;
    const steps = [
      ...(doc.runs?.steps ?? []),
      ...Object.values(doc.jobs ?? {}).flatMap((job) => job.steps ?? []),
    ];
    return steps
      .filter((step) => step.uses?.startsWith('astral-sh/setup-uv@'))
      .map((step) => ({ file: relative(ROOT, path), text, step }));
  });
}

describe('setup-uv never waits on a blocked mirror', () => {
  const steps = setupUvSteps();

  test('the repository has at least one setup-uv step to check', () => {
    expect(steps.length).toBeGreaterThan(0);
  });

  test.each(steps.map((entry) => [entry.file, entry] as const))(
    '%s skips the Astral mirror or allows its host',
    (_file, { text, step }) => {
      const skipsMirror = String(step.with?.['download-from-astral-mirror']) === 'false';
      // A composite action cannot know its caller's allowlist, so only a
      // workflow file that lists the host itself counts as allowing it.
      const allowsHost = text.includes(`${MIRROR_HOST}:443`);

      expect(skipsMirror || allowsHost).toBe(true);
    }
  );
});
