// Token permission and secret classification for the cache-safety detector.
import type { Job, Workflow } from './types';

/** Write scopes that let a job publish, deploy, push, mint tokens or write caches/artifacts. */
export const PUBLISHING_SCOPES = ['actions', 'attestations', 'contents', 'deployments', 'id-token', 'packages', 'pages'];
const ALL_WRITE = [...PUBLISHING_SCOPES, 'issues', 'pull-requests'];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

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

/** Names of the secrets a job can read, from the job and the workflow-level env and defaults. */
export const secretsOf = (job: Job, wf: Workflow): string[] =>
  [...JSON.stringify([job, wf.env ?? null, wf.defaults ?? null]).matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]);

/** A secret other than the job's own GITHUB_TOKEN. */
export const holdsSecret = (job: Job, wf: Workflow): boolean => secretsOf(job, wf).some((s) => s !== 'GITHUB_TOKEN');
