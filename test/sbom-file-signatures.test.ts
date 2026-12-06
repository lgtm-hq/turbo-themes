import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { fakeBin, makeAssets, runScript, SCRIPTS, SIGNED, tmp } from './helpers/sbom-release';

const CORE = join(SCRIPTS, 'verify-sbom-file-signatures.sh');
const SIGNATURES = join(SCRIPTS, 'verify-sbom-release-signatures.sh');
// Both paths share verify-sbom-file-signatures.sh: before the upload on this run's
// artifact, after it on the assets downloaded from the release.
describe.each([
  ['verify-sbom-file-signatures.sh on the artifact', 'artifact'],
  ['verify-sbom-release-signatures.sh on the release', 'release'],
] as const)('%s (issue #1342)', { timeout: 30_000 }, (_label, mode) => {
  const SIGNER = 'https://github.com/lgtm-hq/lgtm-ci/.github/workflows/reusable-sbom.yml@' + 'a'.repeat(40);
  const RUN_ID = '4242';
  const ENV = {
    GH_TOKEN: 'x',
    SIGNER_IDENTITY: SIGNER,
    WORKFLOW_REF: 'refs/tags/v1.2.3',
    WORKFLOW_SHA: 'b'.repeat(40),
    WORKFLOW_TRIGGER: 'push',
    RUN_ID,
  };
  /** A bundle whose certificate bytes carry the given run invocation URI. */
  const bundle = (runUri: string): string => {
    const der = Buffer.concat([Buffer.from([0x30, 0x82, 0x0c, 0x4b]), Buffer.from(runUri), Buffer.from([0x30, 0x31])]);
    return JSON.stringify({ verificationMaterial: { certificate: { rawBytes: der.toString('base64') } } });
  };
  const ownRun = `https://github.com/lgtm-hq/turbo-themes/actions/runs/${RUN_ID}/attempts/1`;
  const releaseFiles = (runUri = ownRun) =>
    makeAssets(Object.fromEntries(SIGNED.map((n) => [`${n}.bundle`, bundle(runUri)])));

  /** Each cosign call's arguments, as logged one per line by the fake. */
  const cosignCalls = (log: string): string[][] => {
    if (!existsSync(log)) return [];
    const calls: string[][] = [[]];
    for (const line of readFileSync(log, 'utf8').split('\n').slice(0, -1)) {
      if (line === '--end--') calls.push([]);
      else calls[calls.length - 1].push(line);
    }
    return calls.slice(0, -1);
  };
  const flag = (args: string[], name: string): string | undefined => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
  };
  const expectPinnedCall = (args: string[], name: string): void => {
    expect(flag(args, '--bundle')?.endsWith(`/${name}.bundle`), args.join(' ')).toBe(true);
    expect(flag(args, '--certificate-identity')).toBe(SIGNER);
    expect(flag(args, '--certificate-oidc-issuer')).toBe('https://token.actions.githubusercontent.com');
    expect(flag(args, '--certificate-github-workflow-repository')).toBe('lgtm-hq/turbo-themes');
    expect(flag(args, '--certificate-github-workflow-ref')).toBe('refs/tags/v1.2.3');
    expect(flag(args, '--certificate-github-workflow-sha')).toBe('b'.repeat(40));
    expect(flag(args, '--certificate-github-workflow-trigger')).toBe('push');
    expect(args[0]).toBe('verify-blob');
    expect(args.at(-1)?.endsWith(`/${name}`)).toBe(true);
    expect(args.length).toBe(16);
    for (const arg of args) expect(arg).not.toMatch(/regexp|insecure|offline/);
  };

  /** Runs with a fake gh serving `assets` and a fake cosign logging its arguments. */
  const run = (assets: string, manifest: string, env: Record<string, string> = {}, cosignFails = '') => {
    const log = join(tmp('sbom-cosign-'), 'log');
    const bin = fakeBin({
      gh: [
        'if [[ "$1 $2 $3 $4 $5" == "release download v1.2.3 --repo lgtm-hq/turbo-themes" && "$6" == --dir ]]; then',
        `  cp -R '${assets}'/. "$7"/`,
        'else',
        '  echo "unexpected gh call: $*" >&2; exit 1',
        'fi',
      ].join('\n'),
      cosign: [
        `printf '%s\\n' "$@" '--end--' >> '${log}'`,
        `[[ -n '${cosignFails}' && "\${*: -1}" == *'${cosignFails || 'none'}' ]] && exit 1`,
        'exit 0',
      ].join('\n'),
    });
    const result =
      mode === 'release'
        ? runScript(SIGNATURES, ['lgtm-hq/turbo-themes', 'v1.2.3', manifest], { ...ENV, ...env }, bin)
        : runScript(CORE, ['lgtm-hq/turbo-themes', assets, manifest], { ...ENV, ...env }, bin);
    return { ...result, cosign: cosignCalls(log) };
  };

  test('verifies all three SBOMs against the pinned identity and this run', () => {
    const { dir, manifest } = releaseFiles();
    const result = run(dir, manifest);
    expect(result.status, result.stderr).toBe(0);
    expect(result.cosign).toHaveLength(3);
    for (const [i, name] of SIGNED.entries()) expectPinnedCall(result.cosign[i], name);
    expect(result.stdout).toContain('All 3 SBOMs verify for this run');
  });

  test('fails when cosign rejects a signature', () => {
    const { dir, manifest } = releaseFiles();
    const result = run(dir, manifest, {}, 'sbom.cyclonedx.xml');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/signature of sbom\.cyclonedx\.xml does not verify/);
  });

  test('fails on a bundle signed in another run, even for the same commit', () => {
    const { dir, manifest } = releaseFiles('https://github.com/lgtm-hq/turbo-themes/actions/runs/4241/attempts/1');
    const result = run(dir, manifest);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/was not issued to run 4242/);
  });

  test('fails on a run ID that only shares a prefix with this run', () => {
    const { dir, manifest } = releaseFiles('https://github.com/lgtm-hq/turbo-themes/actions/runs/42421/attempts/1');
    expect(run(dir, manifest).status).toBe(1);
  });

  test('fails on a bundle signed in another repository', () => {
    const { dir, manifest } = releaseFiles(`https://github.com/lgtm-hq/other/actions/runs/${RUN_ID}/attempts/1`);
    expect(run(dir, manifest).status).toBe(1);
  });

  test('fails when the files differ from the checked artifact', () => {
    const { dir, manifest } = releaseFiles();
    writeFileSync(join(dir, 'sbom.spdx.json'), 'replaced\n');
    const result = run(dir, manifest);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/differ from this run's checked artifact/);
    expect(result.cosign).toEqual([]);
  });

  test('fails when there is another file', () => {
    const { dir, manifest } = releaseFiles();
    writeFileSync(join(dir, 'extra.txt'), 'x');
    const result = run(dir, manifest);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/does not hold exactly the six SBOM files/);
    expect(result.cosign).toEqual([]);
  });

  test.each([
    ['a signer regexp', { SIGNER_IDENTITY: 'https://github.com/lgtm-hq/lgtm-ci/.*' }],
    ['a signer at a tag', { SIGNER_IDENTITY: 'https://github.com/lgtm-hq/lgtm-ci/.github/workflows/reusable-sbom.yml@v1' }],
    ['another signer workflow', { SIGNER_IDENTITY: SIGNER.replace('reusable-sbom.yml', 'reusable-x.yml') }],
    ['a short workflow SHA', { WORKFLOW_SHA: 'abc' }],
    ['a non-numeric run ID', { RUN_ID: '1 2' }],
    ['a pull request trigger', { WORKFLOW_TRIGGER: 'pull_request' }],
    ['a malformed ref', { WORKFLOW_REF: 'main' }],
  ])('rejects %s before running cosign', (_label, env) => {
    const { dir, manifest } = releaseFiles();
    const result = run(dir, manifest, env);
    expect(result.status).toBe(1);
    expect(result.cosign).toEqual([]);
  });
});
