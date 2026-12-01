// Recognising the actions a step uses, and reading their `with:` switches,
// for the cache-safety detector.
import { isExpr } from './expressions';
import { ACTIONS_DIR, isLocal, localActionPath } from './local-actions';
import type { Step } from './types';

/** Lower-cased `owner/repo[/path]` of a step's action; GitHub matches these case-insensitively. */
export const usesOf = (step: Step): string => (step.uses ?? '').split('@')[0].toLowerCase();

const CACHE_ACTIONS = new Set(['actions/cache', 'actions/cache/restore', 'actions/cache/save']);
export const isCacheStep = (step: Step): boolean => CACHE_ACTIONS.has(usesOf(step));
export const restoresCache = (step: Step): boolean => isCacheStep(step) && usesOf(step) !== 'actions/cache/save';
/** actions/download-artifact, or a third-party action of the same name. */
export const downloadsArtifact = (step: Step): boolean => /(^|[/-])download-artifact$/.test(usesOf(step));

/** On, or an expression that could evaluate to on. */
export const maybeOn = (v: unknown): boolean => v === true || v === 'true' || isExpr(v);
export const definitelyOff = (v: unknown): boolean => v === false || v === 'false';
export const definitelyOn = (v: unknown): boolean => v === true || v === 'true';

/**
 * Why a step restores or saves a tool cache, for a publishing job. A local
 * action is judged by its expanded steps, except that setup-env's own
 * `cache` input is checked too.
 */
export function toolCacheProblems(s: Step): string[] {
  const w = s.with ?? {};
  const u = usesOf(s);
  const out: string[] = [];
  if (isCacheStep(s)) out.push(`uses ${u}`);
  else if (u === 'oven-sh/setup-bun') {
    if (!definitelyOn(w['no-cache'])) out.push('needs no-cache: true');
  } else if (u === 'actions/setup-node') {
    if (!definitelyOff(w['package-manager-cache'])) out.push('needs package-manager-cache: false');
    if (w.cache !== undefined || w['cache-dependency-path'] !== undefined) out.push('must not set cache or cache-dependency-path');
  } else if (u === 'actions/setup-python') {
    if (w.cache !== undefined && w.cache !== '') out.push('must not set cache');
  } else if (u === 'actions/setup-go') {
    if (!definitelyOff(w.cache)) out.push('needs cache: false (on by default)');
  } else if (u === 'ruby/setup-ruby') {
    if (maybeOn(w['bundler-cache'])) out.push('must not enable bundler-cache');
  } else if (u === 'astral-sh/setup-uv') {
    if (!definitelyOff(w['enable-cache'])) out.push('needs enable-cache: false');
  } else if (localActionPath(s.uses ?? '') === `${ACTIONS_DIR}/setup-env`) {
    const mode = String(w.cache ?? 'false');
    if (mode !== 'false') out.push(`has cache: ${mode}`);
  } else if (w.cache !== undefined && !definitelyOff(w.cache) && !isLocal(s.uses)) {
    out.push('sets a cache input');
  }
  return out;
}

/** The hosts a job's harden-runner step allows, in file order; empty when the job has none. */
export function allowedEndpoints(job: { steps?: Step[] }): string[] {
  const harden = (job.steps ?? []).find((s) => usesOf(s) === 'step-security/harden-runner');
  return String(harden?.with?.['allowed-endpoints'] ?? '')
    .split(/\s+/)
    .filter(Boolean);
}
