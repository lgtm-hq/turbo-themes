import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { type ScriptGraph, scriptGraph } from './script-graph';

// Issue #1526 / lgtm-hq/lgtm-ci#1770: what the version-update hook may not
// reach, since lgtm-ci runs the hook job with disable-sudo-and-containers.

export const FORBIDDEN = /\b(?:sudo|docker|podman|nerdctl|buildah)\b/i;

/** Everything a hook runs, walked from the hook as the reusable starts it. */
export function hookGraph(root: string, hook: string): ScriptGraph {
  return scriptGraph(root, root, `./${hook}`);
}

/** Commands and files reached from the hook that mention sudo or a container runtime. */
export function offenders(root: string, hook: string, graph = hookGraph(root, hook)): string[] {
  return [
    ...graph.commands.filter((c) => FORBIDDEN.test(c.command)).map((c) => `${c.cwd}: ${c.command}`),
    ...graph.files.filter((f) => FORBIDDEN.test(readFileSync(f, 'utf8'))).map((f) => relative(root, f)),
  ];
}
