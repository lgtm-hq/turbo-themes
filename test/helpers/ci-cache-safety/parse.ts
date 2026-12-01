// Parsing workflow and action YAML for the cache-safety detector. Only the
// shapes the detector walks are checked (mappings, the steps list, a step's
// `uses` and `with`); a document that does not fit is reported, and what
// could not be read is left out, rather than throwing or reading as safe.
import { load } from 'js-yaml';
import { isRecord } from './records';
import type { Action, Job, Step, Workflow } from './types';

/** A parsed value, or why the text could not be parsed. */
function parseYaml(text: string): { value: unknown } | { error: string } {
  try {
    return { value: load(text) };
  } catch (err: unknown) {
    return { error: err instanceof Error ? (err.message.split('\n')[0] ?? err.name) : String(err) };
  }
}

/** The steps of a job or composite; every step that does not fit is reported and left out. */
function parseSteps(raw: unknown, where: string, problems: string[]): Step[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    problems.push(`${where}: steps is not a list`);
    return [];
  }
  const steps: Step[] = [];
  raw.forEach((s: unknown, i) => {
    const at = `${where}: step ${i + 1}`;
    if (!isRecord(s)) problems.push(`${at} is not a mapping`);
    else if (s.uses !== undefined && typeof s.uses !== 'string') problems.push(`${at}: uses is not a string`);
    else if (s.with != null && !isRecord(s.with)) problems.push(`${at}: with is not a mapping`);
    else {
      steps.push({
        ...s,
        name: s.name == null ? undefined : String(s.name),
        uses: typeof s.uses === 'string' ? s.uses : undefined,
        if: s.if == null ? undefined : String(s.if),
        with: isRecord(s.with) ? s.with : undefined,
      });
    }
  });
  return steps;
}

const needsOf = (raw: unknown): string[] => (Array.isArray(raw) ? raw.map(String) : raw == null ? [] : [String(raw)]);

/** A workflow, with the problems that kept any part of it from being read. */
export function parseWorkflow(file: string, text: string): { wf: Workflow; problems: string[] } {
  const parsed = parseYaml(text);
  if ('error' in parsed) return { wf: {}, problems: [`${file}: not valid YAML (${parsed.error})`] };
  const doc = parsed.value;
  if (!isRecord(doc)) return { wf: {}, problems: [`${file}: the workflow is not a mapping`] };
  const problems: string[] = [];
  if (doc.jobs != null && !isRecord(doc.jobs)) problems.push(`${file}: jobs is not a mapping`);
  const jobs: Record<string, Job> = {};
  for (const [id, raw] of Object.entries(isRecord(doc.jobs) ? doc.jobs : {})) {
    if (!isRecord(raw)) {
      problems.push(`${file}#${id}: the job is not a mapping`);
      continue;
    }
    if (raw.uses != null && typeof raw.uses !== 'string') {
      problems.push(`${file}#${id}: uses is not a string`);
      continue;
    }
    if (raw.with != null && !isRecord(raw.with)) problems.push(`${file}#${id}: with is not a mapping`);
    if (raw.outputs != null && !isRecord(raw.outputs)) problems.push(`${file}#${id}: outputs is not a mapping`);
    jobs[id] = {
      ...raw,
      uses: typeof raw.uses === 'string' ? raw.uses : undefined,
      if: raw.if == null ? undefined : String(raw.if),
      with: isRecord(raw.with) ? raw.with : undefined,
      outputs: isRecord(raw.outputs)
        ? Object.fromEntries(Object.entries(raw.outputs).map(([k, v]) => [k, String(v)]))
        : undefined,
      needs: needsOf(raw.needs),
      steps: parseSteps(raw.steps, `${file}#${id}`, problems),
    };
  }
  return { wf: { ...doc, name: typeof doc.name === 'string' ? doc.name : undefined, jobs }, problems };
}

/** A local action, or undefined with the problems when it is not a mapping. */
export function parseAction(path: string, text: string): { action?: Action; problems: string[] } {
  const parsed = parseYaml(text);
  if ('error' in parsed) return { problems: [`${path}: not valid YAML (${parsed.error})`] };
  const doc = parsed.value;
  if (!isRecord(doc)) return { problems: [`${path}: the action is not a mapping`] };
  const problems: string[] = [];
  const runs = isRecord(doc.runs) ? doc.runs : {};
  if (doc.runs != null && !isRecord(doc.runs)) problems.push(`${path}: runs is not a mapping`);
  const inputs: Record<string, { default?: unknown }> = {};
  for (const [name, spec] of Object.entries(isRecord(doc.inputs) ? doc.inputs : {})) {
    inputs[name] = isRecord(spec) ? { default: spec.default } : {};
  }
  const action: Action = {
    inputs,
    runs: {
      using: typeof runs.using === 'string' ? runs.using : undefined,
      steps: parseSteps(runs.steps, path, problems),
    },
  };
  return { action, problems };
}
