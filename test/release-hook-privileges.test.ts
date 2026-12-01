import { existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';
import { hookGraph, offenders } from './helpers/hook-privileges';
import { hookScript, ROOT } from './helpers/release-version-pr-caller';
import type { ScriptGraph } from './helpers/script-graph';

// Issue #1526 / lgtm-hq/lgtm-ci#1770: lgtm-ci is turning on harden-runner's
// disable-sudo-and-containers for the version-update hook job. The hook and every
// script it runs must therefore never call sudo or a container runtime;
// this fails as soon as any of them mentions one. The walker's own tests are
// in test/script-graph.test.ts.

const HOOK = hookScript();

describe('the version-update hook needs no sudo and no containers', () => {
  // Walked lazily, once: a refusal fails a named test, not the whole file.
  let walked: { graph: ScriptGraph } | { error: unknown } | undefined;
  const graph = (): ScriptGraph => {
    if (walked === undefined) {
      try {
        walked = { graph: hookGraph(ROOT, HOOK) };
      } catch (error: unknown) {
        walked = { error };
      }
    }
    if ('error' in walked) throw walked.error;
    return walked.graph;
  };

  test('neither the hook nor anything it runs mentions sudo or a container runtime', () => {
    expect(offenders(ROOT, HOOK, graph())).toEqual([]);
  });

  test('the walk reaches the hook, the build scripts and the bundler config', () => {
    const files = graph().files.map((f) => relative(ROOT, f));
    expect(files).toContain(HOOK);
    expect(files).toContain('scripts/prepare-style-dictionary.mjs');
    expect(files).toContain('vite.js.config.js');
    expect(files).toContain('scripts/utils/validation.mjs');
  });

  test('the build scripts dynamic imports are literal and followed into what they load', () => {
    // packages/css/scripts/build.mjs and packages/adapters/bulma/scripts/
    // build-css.mjs load built output; generate-native-contract.mjs loads
    // TypeScript sources, which import a workspace package.
    expect(graph().files.map((f) => relative(ROOT, f))).toEqual(
      expect.arrayContaining([
        'packages/core/dist/tokens/index.js',
        'packages/css/dist/index.js',
        'packages/adapters/bulma/dist/index.js',
        'packages/core/src/tokens/index.ts',
        'packages/css/src/generator.ts',
      ]),
    );
  });

  test('every process a reached module launches is resolved, and the files it names are walked', () => {
    // scriptGraph throws on any launch it cannot resolve. The files a launch
    // names (the formatted sources) are reached through that launch only.
    const files = graph().files.map((f) => relative(ROOT, f));
    const named = graph().launches.flatMap((launch) =>
      launch.command
        .split(/\s+/)
        .filter((word) => existsSync(join(ROOT, launch.cwd, word)) && /\.\w+$/.test(word))
        .map((word) => relative(ROOT, join(ROOT, launch.cwd, word))),
    );
    expect(named.length).toBeGreaterThan(0);
    expect(files).toEqual(expect.arrayContaining(named));
    expect(graph().launches.map((l) => l.command)).toContain('bun run build:core');
  });
});
