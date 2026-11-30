// Token permission and secret classification for the cache-safety detector.
import { contextReferences, type References } from './expressions';
import { isRecord } from './records';
import type { Job, Workflow } from './types';

/** Write scopes that let a job publish, deploy, push, mint tokens or write caches/artifacts. */
export const PUBLISHING_SCOPES = ['actions', 'attestations', 'contents', 'deployments', 'id-token', 'packages', 'pages'];
const ALL_WRITE = [...PUBLISHING_SCOPES, 'issues', 'pull-requests'];

/**
 * Write scopes of a permissions value. Anything that is not `read-all`, `{}`
 * or a map of read/none levels is read as write: an absent or empty block
 * (the repository default), `write-all`, an expression, or an unknown level.
 */
export function writeScopes(perms: unknown): string[] {
  if (perms === 'read-all') return [];
  if (!isRecord(perms)) return ALL_WRITE;
  return Object.entries(perms)
    .filter(([, v]) => v !== 'read' && v !== 'none')
    .map(([k]) => k);
}

/** The permissions a job's token gets: its own block, else the workflow's. */
export const permissionsOf = (job: Job, wf: Workflow): unknown => job.permissions ?? wf.permissions;

/** No permissions at job or workflow level (a bare `permissions:` key counts as none). */
export const usesDefaultPermissions = (job: Job, wf: Workflow): boolean => job.permissions == null && wf.permissions == null;

/**
 * The secrets other than its own GITHUB_TOKEN that a job reads, from the job
 * and the workflow-level env and defaults, by lower-cased name; and the reads
 * that name no secret (`toJSON(secrets)`, `secrets.*`, `secrets[<expression>]`,
 * or `secrets: inherit` on a reusable-workflow call).
 */
export function secretReads(job: Job, wf: Workflow): References {
  const refs = contextReferences([job, wf.env ?? null, wf.defaults ?? null], 'secrets');
  refs.ids.delete('github_token');
  if (job.secrets === 'inherit') refs.dynamic.push('secrets: inherit');
  return refs;
}

/**
 * Reads a secret other than its own GITHUB_TOKEN, reads secrets in a form
 * that names none, or has an expression whose end cannot be found.
 */
export const holdsSecret = (job: Job, wf: Workflow): boolean => {
  const refs = secretReads(job, wf);
  return refs.ids.size > 0 || refs.dynamic.length > 0 || refs.undelimited.length > 0;
};
