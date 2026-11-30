// Reading a checkout's workflows, local actions and Pages bundle manifest
// for the cache-safety detector.
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { ACTIONS_DIR, localActionPath } from './local-actions';
import type { Manifest, Repo } from './types';

/** Every `uses:` string in a parsed YAML document. */
function usesIn(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(usesIn);
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => (k === 'uses' && typeof v === 'string' ? [v] : usesIn(v)));
}

/** The action file GitHub would use in a repository directory, if neither it nor any path component is a symlink. */
function readLocalAction(root: string, dir: string): string | undefined {
  let at = root;
  for (const part of dir === '.' ? [] : dir.split('/')) {
    at = join(at, part);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return undefined;
  }
  // GitHub uses action.yml when it exists in any form, so a symlinked or
  // unreadable action.yml never falls through to action.yaml.
  for (const name of ['action.yml', 'action.yaml']) {
    const st = lstatSync(join(at, name), { throwIfNoEntry: false });
    if (st) return st.isFile() ? readFileSync(join(at, name), 'utf8') : undefined;
  }
  return undefined;
}

/**
 * Read the workflows, local actions and Pages manifest of a checkout: every
 * action under .github/actions, plus any other local action a workflow or
 * action uses, followed transitively.
 */
export function loadRepo(root: string): Repo {
  const wfDir = join(root, '.github/workflows');
  const actDir = join(root, ACTIONS_DIR);
  const workflows: Record<string, string> = {};
  for (const f of readdirSync(wfDir).sort()) {
    if (/\.ya?ml$/.test(f)) workflows[f] = readFileSync(join(wfDir, f), 'utf8');
  }
  const actions: Record<string, string> = {};
  if (existsSync(actDir)) {
    for (const d of readdirSync(actDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const text = readLocalAction(root, `${ACTIONS_DIR}/${d.name}`);
      if (text !== undefined) actions[`${ACTIONS_DIR}/${d.name}`] = text;
    }
  }
  const seen = new Set(Object.keys(actions));
  const pending = [...Object.values(workflows), ...Object.values(actions)];
  for (let text = pending.pop(); text !== undefined; text = pending.pop()) {
    for (const uses of usesIn(load(text))) {
      const path = localActionPath(uses);
      if (path === undefined || seen.has(path)) continue;
      seen.add(path);
      const found = readLocalAction(root, path);
      if (found === undefined) continue;
      actions[path] = found;
      pending.push(found);
    }
  }
  const manifestPath = join(root, '.github/pages-bundle-manifest.json');
  // The manifest is this repository's own checked-in JSON; its shape is pinned by the producers test.
  const manifest = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest) : undefined;
  return { workflows, actions, manifest };
}
