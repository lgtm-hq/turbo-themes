import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { ROOT } from './release-version-pr-caller';
import { scrubbedEnv } from './scrubbed-env';

// Shared sandbox and fixture data for the SBOM release script tests.
export const SCRIPTS = join(ROOT, 'scripts/ci');
const names = spawnSync(
  'bash',
  ['-c', 'source "$1" && printf "%s\\n" "${SBOM_RELEASE_FILES[@]}"', '_', join(SCRIPTS, 'sbom-release-lib.sh')],
  { encoding: 'utf8', env: scrubbedEnv() },
);
if (names.status !== 0) throw new Error(names.stderr || 'Could not read the SBOM release file list');
export const NAMES = names.stdout.trim().split('\n');
export const SIGNED = NAMES.filter((name) => !name.endsWith('.bundle'));

const temps: string[] = [];
export const tmp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
export const fakeBin = (scripts: Record<string, string>): string => {
  const dir = tmp('sbom-bin-');
  for (const [name, body] of Object.entries(scripts)) {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
};
export const runScript = (script: string, args: string[], env: Record<string, string> = {}, bin?: string) =>
  spawnSync('bash', [script, ...args], {
    encoding: 'utf8',
    env: { ...scrubbedEnv(), GITHUB_OUTPUT: '', ...env, PATH: bin ? `${bin}:${process.env.PATH}` : process.env.PATH },
  });

export const makeAssets = (overrides: Record<string, string> = {}): { dir: string; manifest: string } => {
  const dir = tmp('sbom-assets-');
  const pairs: string[] = [];
  for (const name of NAMES) {
    const content = overrides[name] ?? `content of ${name}\n`;
    writeFileSync(join(dir, name), content);
    pairs.push(`${name}=${sha256(content)}`);
  }
  return { dir, manifest: pairs.join(' ') };
};
