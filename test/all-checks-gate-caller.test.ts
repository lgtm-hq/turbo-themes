import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';
import { lgtmCiPins } from './helpers/release-notifier';

// Issue #1269: the caller of lgtm-ci's reusable-all-checks-gate.yml. The gate's
// verdict logic (pending waits, cancelled/failed/missing fail, settle period,
// self-exclusion) is lgtm-ci's and is tested there; these tests pin the
// caller settings that keep it fail-closed in this repository.

const ROOT = join(__dirname, '..');
const WORKFLOWS = join(ROOT, '.github/workflows');
const GATE_FILE = 'quality-all-checks-gate.yml';
const REUSABLE = 'lgtm-hq/lgtm-ci/.github/workflows/reusable-all-checks-gate.yml';
const REUSABLE_JOB_NAME = '✅ All Checks Passed';
const REUSABLE_NAME_READ_AT = 'b01d84807b4e2fd5ee3bf4306c06ae5e97c79caa'; // v0.138.1
const REQUIRED_CONTEXT = 'gate / ✅ All Checks Passed';

type Job = {
  concurrency?: unknown;
  uses?: string;
  with?: Record<string, unknown>;
  permissions?: Record<string, string>;
  'timeout-minutes'?: number;
};
type Workflow = {
  name: string;
  on: Record<string, { types?: string[]; branches?: string[]; workflows?: string[] } | null>;
  permissions?: unknown;
  concurrency?: unknown;
  jobs: Record<string, Job>;
};

const files = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));
const raw = Object.fromEntries(files.map((f) => [f, readFileSync(join(WORKFLOWS, f), 'utf8')]));
const parsed = Object.fromEntries(files.map((f) => [f, load(raw[f]) as Workflow]));
const gate = parsed[GATE_FILE];
const [jobId, job] = Object.entries(gate.jobs)[0];

describe(`${GATE_FILE} (issue #1269)`, () => {
  test('is the only caller of the reusable gate, in a file of its own', () => {
    const callers = files.filter((f) => raw[f].includes(REUSABLE));
    expect(callers).toEqual([GATE_FILE]);
    // Other jobs in the gate's run would go ungated (the gate fails on them).
    expect(Object.keys(gate.jobs)).toEqual(['gate']);
  });

  test('reports the context the docs tell the maintainer to require', () => {
    // The reusable's job display name, read from reusable-all-checks-gate.yml
    // (`jobs.gate.name`) at REUSABLE_NAME_READ_AT. It cannot be read offline,
    // so bumping the pin fails this test until someone re-reads the reusable
    // and confirms (or updates) the name.
    expect(job.uses?.split('@')[1]).toBe(REUSABLE_NAME_READ_AT);
    const context = `${jobId} / ${REUSABLE_JOB_NAME}`;
    expect(context).toBe(REQUIRED_CONTEXT);
    expect(raw[GATE_FILE]).toContain(`Required context once the maintainer adds it: \`${REQUIRED_CONTEXT}\``);
    expect(readFileSync(join(WORKFLOWS, 'TRIGGERS.md'), 'utf8')).toContain(`\`${REQUIRED_CONTEXT}\``);
  });

  test('replaces only its own earlier run for the same PR', () => {
    expect(gate.concurrency).toEqual({
      group: 'all-checks-gate-${{ github.event.pull_request.number || github.ref }}',
      'cancel-in-progress': true,
    });
    // No other workflow may share the group and cancel (or be cancelled by) the gate.
    const others = files.filter((f) => {
      if (f === GATE_FILE) return false;
      const { concurrency, jobs } = parsed[f];
      return JSON.stringify([concurrency, ...Object.values(jobs).map((j) => j.concurrency)]).includes('all-checks-gate-');
    });
    expect(others).toEqual([]);
  });

  test('refreshes failed gates after retries of every other PR workflow', () => {
    const handler = parsed['all-checks-gate-rerun.yml'];
    const names = files
      .filter((f) => f !== GATE_FILE && ('pull_request' in parsed[f].on || 'pull_request_target' in parsed[f].on))
      .map((f) => parsed[f].name);
    expect(handler.on.workflow_run?.workflows?.slice().sort()).toEqual(names.sort());
    expect(handler.on.workflow_run?.types).toEqual(['completed']);
    expect(handler.concurrency).toBeUndefined();
    expect(handler.jobs.refresh.with?.['gate-workflow']).toBe(GATE_FILE);
  });

  test('uses the same lgtm-ci pin as every other lgtm-ci caller, with an exact version comment', () => {
    const pins = lgtmCiPins();
    expect(pins.size).toBe(1);
    const [pin] = [...pins];
    expect(job.uses).toBe(`${REUSABLE}@${pin.split(' ')[0]}`);
    expect(raw[GATE_FILE]).toContain(`${REUSABLE}@${pin}`);
  });

  test('runs on every PR event that can change a check and the merge queue, not on push', () => {
    expect(gate.on.pull_request?.types).toEqual(
      expect.arrayContaining(['opened', 'edited', 'synchronize', 'reopened', 'ready_for_review']),
    );
    expect(gate.on).toHaveProperty('merge_group');
    // On main it would wait on release/deploy runs and could mark main red.
    expect(Object.keys(gate.on).sort()).toEqual(['merge_group', 'pull_request']);
    // pull_request_target would gate the base commit, not the PR head.
    expect(gate.on).not.toHaveProperty('pull_request_target');
  });

  test('is read-only: no workflow-level grant and exactly four read scopes', () => {
    expect(gate.permissions).toEqual({});
    expect(job.permissions).toEqual({ actions: 'read', checks: 'read', contents: 'read', statuses: 'read' });
  });

  test('stays fail-closed: nothing ignored, no empty pass, drafts fail, settle not shortened', () => {
    const inputs = job.with ?? {};
    expect(inputs).not.toHaveProperty('ignore-checks');
    expect(inputs).not.toHaveProperty('head-sha');
    expect(inputs['allow-empty'] ?? false).toBe(false);
    expect(inputs['fail-on-draft']).toBe(true);
    expect(inputs['egress-policy']).toBe('block');
    expect(inputs).not.toHaveProperty('allowed-endpoints');
    expect(inputs).not.toHaveProperty('tooling-ref-allow-divergence');
    expect((inputs['settle-seconds'] as number | undefined) ?? 60).toBeGreaterThanOrEqual(60);
  });

  test('waits longer than any single job a PR can start', () => {
    const prJobTimeouts = files
      .filter((f) => {
        const on: unknown = parsed[f].on;
        if (f === GATE_FILE) return false;
        if (typeof on === 'string') return on === 'pull_request';
        if (Array.isArray(on)) return on.includes('pull_request');
        return typeof on === 'object' && on !== null && 'pull_request' in on;
      })
      .flatMap((f) => [...raw[f].matchAll(/timeout-minutes:\s*(\d+)/g)].map((m) => Number(m[1])));
    const longest = Math.max(...prJobTimeouts);
    const budget = job.with?.['timeout-minutes'] as number;
    // CI build (45) then examples (15) is the longest needs chain; keep room
    // for queueing and the settle period on top of the longest job.
    expect(budget).toBeGreaterThanOrEqual(longest * 2);
  });
});
