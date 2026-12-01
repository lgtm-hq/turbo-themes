import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * This repository's own workspace packages, for the script walker in
 * ./script-graph.ts: a bare import of one of them loads repository code, so
 * it is followed like a relative import, through the package's `exports`.
 */

interface Manifest {
  name?: string;
  workspaces?: string[];
  exports?: string | Record<string, string | Record<string, string>>;
}

function readManifest(dir: string): Manifest {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Manifest;
}

/** Package name → directory, for every workspace the root package.json lists. */
export function workspacePackages(root: string): Map<string, string> {
  const packages = new Map<string, string>();
  for (const pattern of readManifest(root).workspaces ?? []) {
    const dirs = pattern.endsWith('/*')
      ? readdirSync(join(root, pattern.slice(0, -2))).map((name) => join(root, pattern.slice(0, -2), name))
      : [join(root, pattern)];
    for (const dir of dirs) {
      if (!statSync(dir).isDirectory() || !existsSync(join(dir, 'package.json'))) continue;
      const { name } = readManifest(dir);
      if (name) packages.set(name, dir);
    }
  }
  return packages;
}

/** The package a bare specifier names (`@scope/name` or `name`) and its subpath. */
export function splitSpecifier(specifier: string): { name: string; subpath: string } {
  const parts = specifier.split('/');
  const size = specifier.startsWith('@') ? 2 : 1;
  const rest = parts.slice(size).join('/');
  return { name: parts.slice(0, size).join('/'), subpath: rest === '' ? '.' : `./${rest}` };
}

/**
 * The file a bare import of a workspace package loads, through its `exports`
 * (`import`, then `default` condition). Throws when the package does not
 * export the subpath or the target does not exist (it is build output).
 */
export function resolveWorkspaceImport(dir: string, specifier: string): string {
  const { subpath } = splitSpecifier(specifier);
  const { exports } = readManifest(dir);
  const entry = typeof exports === 'string' ? (subpath === '.' ? exports : undefined) : exports?.[subpath];
  const target = typeof entry === 'string' ? entry : (entry?.import ?? entry?.default);
  const file = target === undefined ? undefined : resolve(dir, target);
  if (file === undefined || !existsSync(file)) {
    throw new Error(`cannot resolve ${specifier}: no built export ${subpath} in ${join(dir, 'package.json')}`);
  }
  return file;
}
