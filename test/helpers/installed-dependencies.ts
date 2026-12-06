import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { join, resolve } from 'node:path';
import { workspacePackages } from './workspace-packages';

export interface PackageManifest {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

export interface InstalledPackage {
  manifest: PackageManifest;
  /** Canonical package.json paths of packages that resolve this installation. */
  consumers: Set<string>;
}

/**
 * Read the reachable installed graph without executing dependency code.
 * Resolution follows Node's package search paths from canonical package
 * locations, so nested versions, scoped names and symlink aliases are kept
 * distinct from declared semver ranges. Uninstalled optional/peer packages
 * do not add an edge; an unreadable required dependency fails closed.
 */
export function installedDependencies(root: string): Map<string, InstalledPackage> {
  const roots = new Set(
    [resolve(root), ...workspacePackages(root).values()].map((dir) => realpathSync(join(dir, 'package.json'))),
  );
  const graph = new Map<string, InstalledPackage>();
  const pending: string[] = [];
  const add = (file: string): InstalledPackage => {
    const known = graph.get(file);
    if (known) return known;
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as PackageManifest;
    if (typeof manifest.name !== 'string' || typeof manifest.version !== 'string') {
      throw new Error(`Missing package identity in ${file}`);
    }
    const node = { manifest, consumers: new Set<string>() };
    graph.set(file, node);
    pending.push(file);
    return node;
  };
  roots.forEach(add);
  for (let index = 0; index < pending.length; index += 1) {
    const file = pending[index];
    const manifest = graph.get(file)!.manifest;
    const optional = { ...manifest.peerDependencies, ...manifest.optionalDependencies };
    const required = { ...manifest.dependencies, ...(roots.has(file) ? manifest.devDependencies : {}) };
    const names = new Set([...Object.keys(required), ...Object.keys(optional)]);
    const require = createRequire(file);
    for (const name of names) {
      if (isBuiltin(name)) continue;
      const candidates = require.resolve.paths(name) ?? [];
      const match = candidates.map((dir) => join(dir, name, 'package.json')).find(existsSync);
      if (!match) {
        if (!(name in required) || name in (manifest.optionalDependencies ?? {})) continue;
        throw new Error(`${manifest.name} cannot resolve required dependency ${name}`);
      }
      add(realpathSync(match)).consumers.add(file);
    }
  }
  return graph;
}
