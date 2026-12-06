import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { fakeBin, makeAssets, NAMES, runScript, SCRIPTS, sha256, tmp } from './helpers/sbom-release';

const VERIFY = join(SCRIPTS, 'verify-sbom-release-assets.sh');
describe('verify-sbom-release-assets.sh (issue #1342)', { timeout: 30_000 }, () => {
  type Asset = { name: string; state?: string; size?: number; digest?: string };
  const { manifest } = makeAssets();
  const digestOf = (name: string): string => `sha256:${sha256(`content of ${name}\n`)}`;
  const asset = (name: string): Asset => ({ name, state: 'uploaded', size: 100, digest: digestOf(name) });
  const release = (assets: Asset[], over: Record<string, unknown> = {}) => ({
    tag_name: 'v1.2.3',
    draft: false,
    assets,
    ...over,
  });

  /** Runs the script with a fake gh that answers only the exact release-by-tag path. */
  const run = (body: unknown, tag = 'v1.2.3', repo = 'lgtm-hq/turbo-themes', m = manifest) => {
    const dir = tmp('sbom-verify-');
    const fixture = join(dir, 'release.json');
    writeFileSync(fixture, JSON.stringify(body));
    const gh = fakeBin({
      gh: [
        `if [[ "$1" == api && "$2" == "repos/lgtm-hq/turbo-themes/releases/tags/v1.2.3" && $# -eq 2 ]]; then`,
        `  cat '${fixture}'`,
        'else',
        '  echo "gh: Not Found (HTTP 404)" >&2; exit 1',
        'fi',
      ].join('\n'),
    });
    return runScript(VERIFY, [repo, tag, m], {}, gh);
  };

  test('passes when the release has exactly the six assets of this run', () => {
    const result = run(release(NAMES.map(asset)));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('exactly the 6 SBOM files of this run');
  });

  test('fails on a release with no assets (every release since v0.42.6)', () => {
    const result = run(release([]));
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/has 0 assets, expected 6/);
  });

  test.each(NAMES)('fails when %s is missing', (missing) => {
    const result = run(release(NAMES.filter((n) => n !== missing).map(asset)));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`assets named ${missing}`);
  });

  test('fails on any other asset, SBOM-like or not', () => {
    for (const extra of ['turbo-themes.tgz', 'sbom.syft.json']) {
      const result = run(release([...NAMES.map(asset), asset(extra)]));
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`unexpected asset: ${extra}`);
    }
  });

  test('fails on a duplicate name', () => {
    const result = run(release([...NAMES.map(asset), asset('sbom.spdx.json')].slice(1)));
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/has 2 assets named sbom\.spdx\.json/);
  });

  test('fails when an asset differs from the checked artifact', () => {
    const result = run(
      release(NAMES.map((n) => (n === 'sbom.spdx.json.bundle' ? { ...asset(n), digest: `sha256:${'0'.repeat(64)}` } : asset(n)))),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/sbom\.spdx\.json\.bundle has digest 'sha256:0+', this run's artifact has/);
  });

  test('fails on an asset that is not uploaded or is empty', () => {
    const pending = run(release(NAMES.map((n) => (n === 'sbom.spdx.json' ? { ...asset(n), state: 'open' } : asset(n)))));
    expect(pending.status).toBe(1);
    expect(pending.stderr).toMatch(/sbom\.spdx\.json is in state 'open'/);
    const empty = run(release(NAMES.map((n) => (n.endsWith('.bundle') ? { ...asset(n), size: 0 } : asset(n)))));
    expect(empty.status).toBe(1);
    expect(empty.stderr).toMatch(/\.bundle is empty/);
  });

  test('fails when the API answers for another tag, or the release is a draft', () => {
    expect(run(release(NAMES.map(asset), { tag_name: 'v1.2.4' })).stderr).toMatch(/another tag than v1\.2\.3/);
    expect(run(release(NAMES.map(asset), { draft: true })).stderr).toMatch(/is a draft/);
  });

  test('fails when no release exists for the tag', () => {
    const result = run(release(NAMES.map(asset)), 'v9.9.9');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/No release found for tag v9\.9\.9/);
  });

  test.each([['main'], ['1.2.3'], [''], ['v1.2.3/../x'], ['-v1.2.3']])('rejects tag %j', (tag) => {
    expect(run(release(NAMES.map(asset)), tag).stderr).toMatch(/not a vX\.Y\.Z tag/);
  });

  test('rejects a malformed repository or manifest', () => {
    expect(run(release(NAMES.map(asset)), 'v1.2.3', '../x').stderr).toMatch(/not owner\/name/);
    const short = manifest.split(' ').slice(1).join(' ');
    expect(run(release(NAMES.map(asset)), 'v1.2.3', 'lgtm-hq/turbo-themes', short).stderr).toMatch(
      /manifest does not list exactly/,
    );
  });
});
