import { isExpr, needsReferences, undelimitedReason } from './expressions';
import { expandSteps, localActionPath, unexpandable } from './local-actions';
import { parseAction, parseWorkflow } from './parse';
import {
  holdsSecret,
  permissionsOf,
  PUBLISHING_SCOPES,
  secretReads,
  usesDefaultPermissions,
  writeScopes,
} from './permissions';
import { downloadsArtifact, isCacheStep, maybeOn, restoresCache, toolCacheProblems, usesOf } from './steps';
import type { Action, Findings, Repo, Workflow } from './types';

// Detector for issue #1473: an Actions cache entry is trusted by key alone,
// and anything that can write the default branch's cache scope can plant one.
//
// - No cache step, in a workflow or a local composite action, stores
//   node_modules.
// - No credential-holding job restores a prefix-matched entry (restore-keys
//   or setup-ruby's bundler-cache), directly or through a local composite.
// - Publishing jobs restore and save no tool cache at all. A job is
//   publishing if it holds a registry, Pages or App credential, a publishing
//   write scope, or any secret other than GITHUB_TOKEN; if it produces an
//   artifact the Pages bundle manifest deploys; if its token permissions do
//   not resolve to an explicit job- or workflow-level declaration (issue
//   #1499: the repository default may grant writes); or if a publishing job
//   consumes its artifacts or outputs.
// - Consumption is traced through local composite actions, wherever they live
//   in the repository, and through `needs.<job>` and `needs['<job>']` in any
//   expression (`.result` alone reads no output). A publishing job whose
//   dependencies cannot be read that way (`toJSON(needs)`, `needs[<expression>]`,
//   an expression with no end) is taken to consume every job it needs, and is
//   listed in `unanalysable` (issue #1499). So is any job with a local action
//   that cannot be expanded: one outside the repository, behind a symlink, not
//   a composite, in a cycle or nested too deep.
// - Secrets are read through the same expression scanner, by dot or bracket
//   and in any case. A read that names no secret (`toJSON(secrets)`,
//   `secrets.*`, `secrets[<expression>]`, `secrets: inherit`) holds a
//   credential and is listed in `unanalysable`.
// - A workflow or action whose YAML does not have the shape walked here is
//   listed in `unanalysable` (see parse.ts).
// - Action names are compared case-insensitively, as GitHub resolves them.
//
// Jobs that call a reusable workflow are configured in that workflow (lgtm-ci)
// and are out of scope for the cache rules; one that passes secrets on is
// still listed as a credential job.

/** The `<workflow file>#<job>` keys of the jobs that produce each Pages bundle. */
function bundleProducers(repo: Repo, wfs: Array<{ file: string; wf: Workflow }>, findings: Findings): Set<string> {
  const producerKeys = new Set<string>();
  for (const bundle of repo.manifest?.bundles ?? []) {
    const keys: string[] = [];
    for (const { file, wf } of wfs.filter((w) => w.wf.name === bundle.workflow)) {
      for (const [id, job] of Object.entries(wf.jobs ?? {})) {
        const uploads = (job.steps ?? []).filter((s) => usesOf(s) === 'actions/upload-artifact');
        const produces = uploads.some((s) => {
          const name = s.with?.name;
          if (name === bundle.artifact) return true;
          return isExpr(name) && JSON.stringify(job.strategy ?? null).includes(JSON.stringify(bundle.artifact));
        });
        if (produces) keys.push(`${file}#${id}`);
      }
    }
    findings.producers[bundle.artifact] = keys;
    if (keys.length === 0) findings.unresolvedBundles.push(`${bundle.workflow}: ${bundle.artifact}`);
    keys.forEach((k) => producerKeys.add(k));
  }
  return producerKeys;
}

/**
 * Apply the cache rules. Publishing jobs get no exceptions: the last one, the
 * PyPI publish job's Bun package cache, ended with the build/publish split
 * (issue #1347).
 */
export function analyze(repo: Repo): Findings {
  // Keys are whole repository-relative paths, so `./foo` and
  // `./.github/actions/foo` never share an entry.
  // A document that does not have the shape the detector walks is listed
  // as unanalysable; an action that is not a mapping is left out, so a job
  // using it is unanalysable too.
  const unanalysable = new Set<string>();
  const actions = new Map<string, Action>();
  for (const [key, text] of Object.entries(repo.actions)) {
    const path = localActionPath(`./${key}`) ?? key;
    const { action, problems } = parseAction(path, text);
    problems.forEach((p) => unanalysable.add(p));
    if (action) actions.set(path, action);
  }
  const wfs = Object.entries(repo.workflows).map(([file, text]) => {
    const { wf, problems } = parseWorkflow(file, text);
    problems.forEach((p) => unanalysable.add(p));
    return { file, wf };
  });
  const findings: Findings = {
    nodeModules: [],
    prefixRestore: [],
    publishingCache: [],
    publishingJobs: [],
    credentialJobs: [],
    producers: {},
    unresolvedBundles: [],
    defaultPermissions: [],
    unanalysable: [],
  };

  for (const { file, wf } of wfs) {
    for (const [id, job] of Object.entries(wf.jobs ?? {})) {
      if (usesDefaultPermissions(job, wf)) findings.defaultPermissions.push(`${file}#${id}`);
    }
  }
  const producerKeys = bundleProducers(repo, wfs, findings);

  // Publishing jobs, plus the local jobs whose artifacts or outputs they consume.
  const publishing = new Set<string>();
  for (const { file, wf } of wfs) {
    const jobs = wf.jobs ?? {};
    const visit = (id: string): void => {
      const job = jobs[id];
      const key = `${file}#${id}`;
      if (!job || job.uses || publishing.has(key)) return;
      publishing.add(key);
      const needs = Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];
      const steps = expandSteps(job.steps ?? [], actions);
      const refs = needsReferences(job);
      const unread = [...refs.dynamic, ...refs.undelimited, ...unexpandable(steps)];
      if (needs.length > 0) refs.dynamic.forEach((why) => unanalysable.add(`${key}: ${why}`));
      const consumesAll = unread.length > 0 || steps.some(downloadsArtifact);
      needs.filter((n) => consumesAll || refs.ids.has(String(n).toLowerCase())).forEach(visit);
    };
    for (const [id, job] of Object.entries(jobs)) {
      if (job.uses) continue;
      const key = `${file}#${id}`;
      // Unresolvable permissions (none at either level) count as every write scope.
      const isPublishing =
        producerKeys.has(key) ||
        writeScopes(permissionsOf(job, wf)).some((s) => PUBLISHING_SCOPES.includes(s)) ||
        (job.steps ?? []).some((s) => usesOf(s) === 'actions/create-github-app-token') ||
        holdsSecret(job, wf);
      if (isPublishing) visit(id);
    }
  }

  for (const { file, wf } of wfs) {
    for (const [id, job] of Object.entries(wf.jobs ?? {})) {
      const key = `${file}#${id}`;
      const secrets = secretReads(job, wf);
      secrets.dynamic.forEach((how) => unanalysable.add(`${key}: reads secrets through ${how}`));
      // Also covers every undelimited expression in the job itself.
      secrets.undelimited.forEach((expr) => unanalysable.add(`${key}: ${undelimitedReason(expr)}`));
      if (job.uses) {
        // A reusable-workflow call holds whatever secrets it passes on; its cache steps live in that workflow.
        if (holdsSecret(job, wf)) findings.credentialJobs.push(key);
        continue;
      }
      const isPublishing = publishing.has(key);
      // No permissions block anywhere: the default token, which may be write.
      const isCredential = isPublishing || writeScopes(permissionsOf(job, wf)).length > 0 || holdsSecret(job, wf);
      if (isPublishing) findings.publishingJobs.push(key);
      if (isCredential) findings.credentialJobs.push(key);

      const steps = expandSteps(job.steps ?? [], actions);
      unexpandable(steps).forEach((why) => unanalysable.add(`${key}: ${why}`));
      for (const s of steps) {
        const w = s.with ?? {};
        const where = `${key}: ${[...s.origin, s.name ?? usesOf(s)].join(' > ')}`;
        if (isCacheStep(s) && String(w.path ?? '').includes('node_modules')) findings.nodeModules.push(where);
        if (isCredential) {
          if (restoresCache(s) && w['restore-keys'] !== undefined) findings.prefixRestore.push(`${where} (restore-keys)`);
          if (usesOf(s) === 'ruby/setup-ruby' && maybeOn(w['bundler-cache'])) {
            findings.prefixRestore.push(`${where} (bundler-cache restores by prefix)`);
          }
        }
        if (isPublishing) toolCacheProblems(s).forEach((why) => findings.publishingCache.push(`${where}: ${why}`));
      }
    }
  }
  findings.unanalysable = [...unanalysable];

  for (const [path, action] of actions) {
    for (const s of action.runs?.steps ?? []) {
      if (!isCacheStep(s)) continue;
      if (String(s.with?.path ?? '').includes('node_modules')) findings.nodeModules.push(`${path}: ${s.name}`);
      if (s.with?.['restore-keys'] !== undefined) findings.prefixRestore.push(`${path}: ${s.name} (restore-keys)`);
    }
  }
  return findings;
}
