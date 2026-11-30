import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';
import { WORKFLOW } from './release-sandbox';

// Typed, validated view of .github/workflows/release-version-pr.yml for the
// wiring tests (#1227). The YAML is checked at runtime instead of cast, so a
// structural change fails with a clear message rather than a confusing
// assertion further down.

export interface WorkflowStep {
  id?: string;
  name?: string;
  if?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

export interface VersionPrWorkflow {
  concurrency: { group: string; 'cancel-in-progress': boolean };
  steps: WorkflowStep[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((v) => typeof v === 'string');
}

function isWorkflowStep(value: unknown): value is WorkflowStep {
  if (!isRecord(value)) return false;
  for (const key of ['id', 'name', 'if', 'run', 'uses'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'string') return false;
  }
  if (value.env !== undefined && !isStringRecord(value.env)) return false;
  return value.with === undefined || isRecord(value.with);
}

function isVersionPrWorkflow(value: unknown): value is { concurrency: unknown; jobs: { 'version-pr': { steps: unknown[] } } } {
  if (!isRecord(value) || !isRecord(value.jobs)) return false;
  const job = value.jobs['version-pr'];
  return isRecord(job) && Array.isArray(job.steps);
}

/** Loads the workflow and validates the parts the tests read. */
export function loadVersionPrWorkflow(): VersionPrWorkflow {
  const parsed: unknown = load(readFileSync(WORKFLOW, 'utf8'));
  if (!isVersionPrWorkflow(parsed)) throw new Error('release-version-pr.yml: expected jobs.version-pr.steps');
  const steps = parsed.jobs['version-pr'].steps;
  steps.forEach((step, index) => {
    if (!isWorkflowStep(step)) throw new Error(`release-version-pr.yml: step ${index} has an unexpected shape`);
  });
  const { concurrency } = parsed;
  if (
    !isRecord(concurrency) ||
    typeof concurrency.group !== 'string' ||
    typeof concurrency['cancel-in-progress'] !== 'boolean'
  ) {
    throw new Error('release-version-pr.yml: expected concurrency.group and cancel-in-progress');
  }
  return {
    concurrency: { group: concurrency.group, 'cancel-in-progress': concurrency['cancel-in-progress'] },
    steps: steps.filter(isWorkflowStep),
  };
}

/**
 * Turns flat keys such as `steps.create_pr.outcome` into the nested context
 * the expression helper evaluates, so tables can list only what is set.
 */
export function stepsContext(flat: Record<string, string>): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(flat)) {
    const keys = path.split('.');
    const last = keys.pop();
    if (last === undefined) throw new Error('empty context path');
    let node = root;
    for (const key of keys) {
      const next = node[key];
      if (isRecord(next)) {
        node = next;
      } else {
        const created: Record<string, unknown> = {};
        node[key] = created;
        node = created;
      }
    }
    node[last] = value;
  }
  return root;
}
