// Local action paths and composite expansion for the cache-safety detector.
// Actions are keyed by their normalised repository-relative directory, so
// `./foo` and `./.github/actions/foo` never share an entry (issue #1499).
import { posix } from 'node:path';
import { evalCondition, isExpr, resolveValue } from './expressions';
import type { Action, FlatStep, Step } from './types';

export const ACTIONS_DIR = '.github/actions';
/** Composites nested deeper than this are not expanded, and the job is unanalysable. */
export const MAX_DEPTH = 6;

export const isLocal = (uses: string | undefined): boolean => (uses ?? '').startsWith('./');

/**
 * The repository-relative directory a local `uses:` names, normalised
 * (`././a/./b/` is `a/b`), or undefined when it leaves the repository.
 */
export function localActionPath(uses: string): string | undefined {
  if (!isLocal(uses)) return undefined;
  const p = posix.normalize(uses).replace(/\/+$/, '') || '.';
  return p === '..' || p.startsWith('../') || p.startsWith('/') ? undefined : p;
}

/** Steps with every local composite inlined; a local step that cannot be inlined says why. */
export function expandSteps(steps: Step[], actions: Map<string, Action>, origin: string[] = []): FlatStep[] {
  const out: FlatStep[] = [];
  for (const step of steps) {
    const flat: FlatStep = { ...step, origin };
    out.push(flat);
    if (!isLocal(step.uses)) continue;
    const path = localActionPath(step.uses ?? '');
    const action = path === undefined ? undefined : actions.get(path);
    if (path === undefined || !action) {
      flat.unresolved = 'cannot be resolved to a local action in the repository';
    } else if (action.runs?.using !== 'composite') {
      flat.unresolved = 'is not a composite action';
    } else if (origin.includes(path)) {
      flat.unresolved = 'is part of a composite cycle';
    } else if (origin.length >= MAX_DEPTH) {
      flat.unresolved = `is nested more than ${MAX_DEPTH} composites deep`;
    }
    if (flat.unresolved || !action || path === undefined) continue;
    const inputs: Record<string, string | undefined> = {};
    for (const [name, spec] of Object.entries(action.inputs ?? {})) {
      const given = step.with?.[name];
      const raw = given ?? spec.default;
      inputs[name] = raw === undefined || isExpr(raw) ? undefined : String(raw);
    }
    const inner = (action.runs?.steps ?? [])
      .filter((s) => (s.if === undefined ? true : evalCondition(s.if, inputs) !== false))
      .map((s) => ({
        ...s,
        with: s.with && Object.fromEntries(Object.entries(s.with).map(([k, v]) => [k, resolveValue(v, inputs)])),
      }));
    out.push(...expandSteps(inner, actions, [...origin, path]));
  }
  return out;
}

/** Why each local action step in an expanded job could not be inlined. */
export const unexpandable = (steps: FlatStep[]): string[] =>
  steps.filter((s) => s.unresolved).map((s) => `uses ${s.uses}, which ${s.unresolved}`);
