import { accessSync, constants, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, test } from 'vitest';
import { render } from './helpers/gha-expression';
import { lgtmCiPins } from './helpers/release-notifier';
import { CALLER_FILE, hookAllowedPaths, loadVersionPrCaller, REUSABLE, ROOT } from './helpers/release-version-pr-caller';

// Issue #1526: version PRs come from lgtm-ci's reusable-release-version-pr.yml.
// What the reusable does with these inputs (live-tip computation, own-PR
// identification, the tokenless hook job, path and size checks, failure
// issues) is lgtm-ci's and tested there; these tests pin the caller settings
// this repository chose and that the maintainer approved.

const caller = loadVersionPrCaller();
const [job] = caller.jobs;
const inputs = job.with;
const EXACT = /^\d+\.\d+\.\d+$/;

/** Every path value of the ecosystem-config overrides. */
// The ecosystem-config keys lgtm-ci's updaters read, by kind. A key in
// neither set fails the test, so a new one is classified on purpose.
const PATH_KEYS = new Set(['package', 'pyproject', 'init', 'version-rb', 'version-swift']);
const NAME_KEYS = new Set(['gem']);

function updaterOverridePaths(): string[] {
  const config = JSON.parse(String(inputs['ecosystem-config'])) as Record<string, Record<string, string>>;
  const paths = Object.entries(config).flatMap(([ecosystem, overrides]) =>
    Object.entries(overrides).flatMap(([key, value]) => {
      if (PATH_KEYS.has(key)) return [value];
      if (NAME_KEYS.has(key)) return [];
      throw new Error(`ecosystem-config ${ecosystem}.${key}: unknown key, classify it as a path or a name`);
    }),
  );
  return [...new Set(paths)];
}

/** From the `## [Unreleased]` heading up to the next release heading or the end. */
function unreleasedSection(changelog: string): string {
  const start = changelog.indexOf('## [Unreleased]');
  if (start === -1) throw new Error('CHANGELOG.md has no "## [Unreleased]" heading');
  const next = changelog.indexOf('\n## [', start + 1);
  return changelog.slice(start, next === -1 ? undefined : next + 1);
}

/** Placeholder bullets the old local renderer left behind. */
function placeholders(section: string): string[] {
  return section.split('\n').filter((line) => /^- TBD\b/.test(line));
}

function eventContext(eventName: string, ref: string): Record<string, unknown> {
  return { github: { event_name: eventName, ref, repository: 'lgtm-hq/turbo-themes' } };
}

describe(`${CALLER_FILE} (issue #1526)`, () => {
  test('is one job that only calls the reusable, and the only caller of it', () => {
    expect(caller.jobs.map((j) => j.id)).toEqual(['version-pr']);
    const workflows = readdirSync(join(ROOT, '.github/workflows')).filter((f) => /\.ya?ml$/.test(f));
    const callers = workflows.filter((f) => readFileSync(join(ROOT, '.github/workflows', f), 'utf8').includes(REUSABLE));
    expect(callers).toEqual([CALLER_FILE.split('/').pop()]);
  });

  test('uses the repository-wide lgtm-ci pin with its exact version comment', () => {
    const pins = lgtmCiPins();
    expect(pins.size).toBe(1);
    const [pin] = [...pins];
    expect(job.uses).toBe(`${REUSABLE}@${pin.split(' ')[0]}`);
    expect(caller.raw).toContain(`${REUSABLE}@${pin}`);
  });

  test('keeps the triggers of the old workflow: pushes to main and manual runs', () => {
    expect(caller.on).toEqual({ push: { branches: ['main'] }, workflow_dispatch: null });
  });

  test('serialises every run in one group without cancelling a pending one', () => {
    // A manual run may start from any branch: it must still share the group.
    const groups = [
      eventContext('push', 'refs/heads/main'),
      eventContext('workflow_dispatch', 'refs/heads/main'),
      eventContext('workflow_dispatch', 'refs/heads/some-branch'),
    ].map((context) => render(caller.concurrency.group, context));
    expect(new Set(groups).size).toBe(1);
    expect(caller.concurrency['cancel-in-progress']).toBe(false);
  });

  test('grants nothing at workflow level and exactly what the reusable requests', () => {
    expect(caller.permissions).toEqual({});
    // prepare: contents/pull-requests read; version-update-hook: contents
    // read; version-pr: contents/pull-requests write; report-release-failure:
    // actions read, issues write. A job cannot get more than the caller grants.
    expect(job.permissions).toEqual({
      actions: 'read',
      contents: 'write',
      issues: 'write',
      'pull-requests': 'write',
    });
  });

  test('passes the release App by name, nothing inherited', () => {
    expect(job.secrets).toEqual({
      RELEASE_APP_ID: '${{ secrets.RELEASE_APP_ID }}',
      RELEASE_APP_PRIVATE_KEY: '${{ secrets.RELEASE_APP_PRIVATE_KEY }}',
    });
  });

  test('sets only the decided inputs; release rules, changelog, labels and branch stay shared defaults', () => {
    expect(Object.keys(inputs).sort()).toEqual(
      [
        'auto-merge',
        'ecosystem-config',
        'ecosystems',
        'egress-policy',
        'hook-allowed-endpoints',
        'hook-allowed-paths',
        'hook-bun-version-file',
        'hook-node-version',
        'manifests',
        'version-update-script',
      ].sort(),
    );
    // Off, as in py-lintro: the reusable holds auto-merge off after a failed
    // run, not after a cancelled or timed-out one.
    expect(inputs['auto-merge']).toBe(false);
    expect(inputs['egress-policy']).toBe('block');
  });

  test("writes every version file with lgtm-ci's built-in updaters", () => {
    expect(inputs.ecosystems).toBe('node,python,ruby,swift');
    expect(JSON.parse(String(inputs.manifests))).toEqual({ VERSION: 'raw' });
  });

  test('points each updater path override at a tracked file', () => {
    const overrides = updaterOverridePaths();
    expect(overrides.length).toBeGreaterThan(0);
    const tracked = execFileSync('git', ['ls-files', '--', ...overrides], { cwd: ROOT, encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
    expect(tracked.sort()).toEqual([...overrides].sort());
  });

  test('lets the hook write nothing the updaters or the changelog step write', () => {
    // package.json and CHANGELOG.md are the node updater's and the changelog
    // step's default paths; the rest is configured above.
    const builtIn = [
      ...updaterOverridePaths(),
      ...Object.keys(JSON.parse(String(inputs.manifests))),
      'package.json',
      'CHANGELOG.md',
    ];
    expect(hookAllowedPaths(caller).filter((path) => builtIn.includes(path))).toEqual([]);
  });

  test('leaves no "- TBD" bullet under Unreleased for lgtm-ci to carry into a release', () => {
    // lgtm-ci merges whatever is under "## [Unreleased]" into the new section.
    // Its own empty headings there carry nothing: it writes them itself.
    const unreleased = unreleasedSection(readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8'));
    expect(unreleased.startsWith('## [Unreleased]\n')).toBe(true);
    expect(placeholders(unreleased)).toEqual([]);
  });

  test('the placeholder check finds a placeholder under Unreleased and nowhere else', () => {
    const text = '# Changelog\n\n## [Unreleased]\n\n### Added\n\n- TBD\n\n## [1.0.0] - 2026-01-01\n\n- TBD\n';
    expect(placeholders(unreleasedSection(text))).toEqual(['- TBD']);
    expect(unreleasedSection('# Changelog\n\n## [Unreleased]\n\n### Added\n')).toBe('## [Unreleased]\n\n### Added\n');
  });

  test('adds the npm registry to the tokenless hook job only', () => {
    // allowed-endpoints would reach the token-holding jobs too.
    expect(inputs).not.toHaveProperty('allowed-endpoints');
    expect(inputs['hook-allowed-endpoints']).toBe('registry.npmjs.org:443');
  });

  test('installs exact toolchain versions in the hook job', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, String(inputs['hook-bun-version-file'])), 'utf8')) as {
      packageManager: string;
    };
    expect(manifest.packageManager).toMatch(/^bun@\d+\.\d+\.\d+$/);
    expect(String(inputs['hook-node-version'])).toMatch(EXACT);
  });

  test('runs an executable hook script from this repository', () => {
    const script = String(inputs['version-update-script']);
    expect(script.startsWith('scripts/ci/')).toBe(true);
    expect(() => accessSync(join(ROOT, script), constants.X_OK)).not.toThrow();
  });

  test('lists each path the hook may change once, as a tracked file outside .github', () => {
    const paths = hookAllowedPaths(caller);
    expect(paths).toEqual([...new Set(paths)].sort());
    const tracked = execFileSync('git', ['ls-files', '--', ...paths], { cwd: ROOT, encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
    expect(tracked.sort()).toEqual(paths);
    expect(paths.filter((p) => p.startsWith('.github/'))).toEqual([]);
  });
});
