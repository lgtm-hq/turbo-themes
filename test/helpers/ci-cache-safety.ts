import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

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
// - Consumption is traced through local composite actions and through
//   `needs.<job>`, `needs['<job>']` and `needs["<job>"]` in any expression.
//   A publishing job whose dependencies cannot be read that way (`toJSON(needs)`,
//   `needs[<expression>]`, a local action that cannot be expanded) is taken to
//   consume every job it needs, and is listed in `unanalysable` (issue #1499).
//
// Jobs that call a reusable workflow are configured in that workflow (lgtm-ci)
// and are out of scope here.

export type Manifest = { bundles: Array<{ id?: string; workflow: string; artifact: string }> };

export type Repo = {
  /** Workflow file name -> YAML text. */
  workflows: Record<string, string>;
  /** Composite action directory name -> YAML text of action.yml or action.yaml. */
  actions: Record<string, string>;
  /** Parsed .github/pages-bundle-manifest.json, if any. */
  manifest?: Manifest;
};

export type Findings = {
  nodeModules: string[];
  prefixRestore: string[];
  publishingCache: string[];
  publishingJobs: string[];
  credentialJobs: string[];
  /** `<manifest artifact>` -> producing `<workflow file>#<job>` keys. */
  producers: Record<string, string[]>;
  unresolvedBundles: string[];
  /** Jobs, including reusable-workflow callers, with no permissions at job or workflow level. */
  defaultPermissions: string[];
  /** Publishing-chain jobs whose use of `needs` could not be traced, with the reason. */
  unanalysable: string[];
};

type With = Record<string, unknown>;
type Step = { name?: string; uses?: string; if?: string; with?: With };
type Job = {
  uses?: string;
  needs?: string | string[];
  permissions?: unknown;
  strategy?: unknown;
  steps?: Step[];
};
type Workflow = { name?: string; permissions?: unknown; env?: unknown; defaults?: unknown; jobs?: Record<string, Job> };
type Action = { inputs?: Record<string, { default?: unknown }>; runs?: { steps?: Step[] } };

/** A step after local composites are expanded; `origin` is the composite chain. */
type FlatStep = Step & { origin: string[] };

/** Write scopes that let a job publish, deploy, push, mint tokens or write caches/artifacts. */
const PUBLISHING_SCOPES = ['actions', 'attestations', 'contents', 'deployments', 'id-token', 'packages', 'pages'];
const LOCAL_ACTION = /^\.\/\.github\/actions\/([^/]+)\/?$/;

const usesOf = (step: Step): string => (step.uses ?? '').split('@')[0];
const CACHE_ACTIONS = new Set(['actions/cache', 'actions/cache/restore', 'actions/cache/save']);
const isCacheStep = (step: Step): boolean => CACHE_ACTIONS.has(usesOf(step));
const restoresCache = (step: Step): boolean => isCacheStep(step) && usesOf(step) !== 'actions/cache/save';

const isExpr = (v: unknown): boolean => typeof v === 'string' && v.includes('${{');
/** On, or an expression that could evaluate to on. */
const maybeOn = (v: unknown): boolean => v === true || v === 'true' || isExpr(v);
const definitelyOff = (v: unknown): boolean => v === false || v === 'false';
const definitelyOn = (v: unknown): boolean => v === true || v === 'true';

/**
 * Evaluate the expression subset used by local composites:
 * `inputs.X == 'v'`, `inputs.X != 'v'`, joined by `||` or `&&` (no parentheses).
 * Returns undefined for anything else or for an unknown input.
 */
export function evalCondition(expr: string, inputs: Record<string, string | undefined>): boolean | undefined {
  const body = expr.trim().replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '');
  if (body.includes('(')) return undefined;
  const or = body.split('||').map((part) =>
    part.split('&&').map((atom): boolean | undefined => {
      const m = atom.trim().match(/^inputs\.([\w-]+)\s*(==|!=)\s*'([^']*)'$/);
      if (!m) return undefined;
      const value = inputs[m[1]];
      if (value === undefined) return undefined;
      return m[2] === '==' ? value === m[3] : value !== m[3];
    }),
  );
  const and = or.map((atoms) =>
    atoms.includes(false) ? false : atoms.includes(undefined) ? undefined : true,
  );
  return and.includes(true) ? true : and.includes(undefined) ? undefined : false;
}

/** Resolve a composite `with:` value: a lone `${{ ... }}` becomes its evaluated boolean when known. */
function resolveValue(v: unknown, inputs: Record<string, string | undefined>): unknown {
  if (typeof v !== 'string' || !isExpr(v)) return v;
  if (!/^\s*\$\{\{[^}]*\}\}\s*$/.test(v)) return v;
  const result = evalCondition(v, inputs);
  return result === undefined ? v : result;
}

function expandSteps(steps: Step[], actions: Map<string, Action>, origin: string[] = []): FlatStep[] {
  const out: FlatStep[] = [];
  for (const step of steps) {
    out.push({ ...step, origin });
    const local = (step.uses ?? '').match(LOCAL_ACTION);
    const action = local ? actions.get(local[1]) : undefined;
    if (!local || !action || origin.includes(local[1]) || origin.length > 5) continue;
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
    out.push(...expandSteps(inner, actions, [...origin, local[1]]));
  }
  return out;
}

/** Every expression in a job: `${{ ... }}` bodies, and `if:` values, which may omit the braces. */
function expressionsOf(value: unknown, key = ''): string[] {
  if (typeof value === 'string') {
    const wrapped = [...value.matchAll(/\$\{\{([\s\S]*?)\}\}/g)].map((m) => m[1]);
    return wrapped.length === 0 && key === 'if' ? [value] : wrapped;
  }
  if (Array.isArray(value)) return value.flatMap((v) => expressionsOf(v));
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => expressionsOf(v, k));
  return [];
}

// Context names are case-insensitive. `needs.<id>.result` reads only the
// job's conclusion; every other named form may carry its outputs.
const NEEDS_DOT = /^needs\s*\.\s*([A-Za-z_][\w-]*)(\s*\.\s*result\b)?/i;
const NEEDS_BRACKET = /^needs\s*\[\s*(['"])([^'"]*)\1\s*\]/i;
const STRING_LITERAL = /'(?:[^']|'')*'/g;

/**
 * The jobs whose outputs a job may read, by lower-cased id, and the forms
 * that name no job (`toJSON(needs)`, `needs.*`, `needs[matrix.job]`).
 */
export function needsReferences(job: unknown): { ids: Set<string>; dynamic: string[] } {
  const ids = new Set<string>();
  const dynamic: string[] = [];
  for (const expr of expressionsOf(job)) {
    // Blank out string literals, keeping offsets, so `'needs'` is not a reference.
    const code = expr.replace(STRING_LITERAL, (s) => `'${' '.repeat(s.length - 2)}'`);
    for (const m of code.matchAll(/(?<![\w.-])needs\b/gi)) {
      const dot = code.slice(m.index).match(NEEDS_DOT);
      const bracket = expr.slice(m.index).match(NEEDS_BRACKET);
      if (dot) {
        if (!dot[2]) ids.add(dot[1].toLowerCase());
      } else if (bracket) {
        ids.add(bracket[2].toLowerCase());
      } else {
        dynamic.push(expr.trim());
      }
    }
  }
  return { ids, dynamic };
}

/** Read the workflows, local composite actions and Pages manifest of a checkout. */
export function loadRepo(root: string): Repo {
  const wfDir = join(root, '.github/workflows');
  const actDir = join(root, '.github/actions');
  const workflows: Record<string, string> = {};
  for (const f of readdirSync(wfDir).sort()) {
    if (/\.ya?ml$/.test(f)) workflows[f] = readFileSync(join(wfDir, f), 'utf8');
  }
  const actions: Record<string, string> = {};
  if (existsSync(actDir)) {
    for (const d of readdirSync(actDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const file = ['action.yml', 'action.yaml'].map((n) => join(actDir, d.name, n)).find(existsSync);
      if (file) actions[d.name] = readFileSync(file, 'utf8');
    }
  }
  const manifestPath = join(root, '.github/pages-bundle-manifest.json');
  const manifest = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest) : undefined;
  return { workflows, actions, manifest };
}

/**
 * Apply the cache rules. Publishing jobs get no exceptions: the last one, the
 * PyPI publish job's Bun package cache, ended with the build/publish split
 * (issue #1347).
 */
export function analyze(repo: Repo): Findings {
  const actions = new Map(Object.entries(repo.actions).map(([name, text]) => [name, load(text) as Action]));
  const wfs = Object.entries(repo.workflows).map(([file, text]) => ({ file, wf: load(text) as Workflow }));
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

  const secretsOf = (job: Job, wf: Workflow): string[] =>
    [...JSON.stringify([job, wf.env ?? null, wf.defaults ?? null]).matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]);
  const ALL_WRITE = [...PUBLISHING_SCOPES, 'issues', 'pull-requests'];
  /**
   * Write scopes of a permissions value. Anything that is not `read-all`, `{}`
   * or a map of read/none levels is read as write: an absent block (the
   * repository default), `write-all`, an expression, or an unknown level.
   */
  const writeScopes = (perms: unknown): string[] => {
    if (perms === 'read-all') return [];
    if (!perms || typeof perms !== 'object' || Array.isArray(perms)) return ALL_WRITE;
    return Object.entries(perms as Record<string, unknown>)
      .filter(([, v]) => v !== 'read' && v !== 'none')
      .map(([k]) => k);
  };
  /** Local action references a job's steps make that cannot be expanded. */
  const unexpandable = (steps: FlatStep[]): string[] =>
    steps
      .map((s) => s.uses ?? '')
      .filter((u) => u.startsWith('./') && !actions.has(u.match(LOCAL_ACTION)?.[1] ?? ''));

  for (const { file, wf } of wfs) {
    for (const [id, job] of Object.entries(wf.jobs ?? {})) {
      if (job.permissions === undefined && wf.permissions === undefined) findings.defaultPermissions.push(`${file}#${id}`);
    }
  }

  // Pages report producers, from the manifest.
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
      // actions/download-artifact, or a third-party action of the same name.
      const downloads = steps.some((s) => /(^|[/-])download-artifact$/.test(usesOf(s)));
      const refs = needsReferences(job);
      const unread = [
        ...refs.dynamic.map((e) => `\${{ ${e} }}`),
        ...unexpandable(steps).map((u) => `uses ${u}, which cannot be expanded`),
      ];
      if (needs.length > 0) unread.forEach((why) => findings.unanalysable.push(`${key}: ${why}`));
      needs.filter((n) => downloads || unread.length > 0 || refs.ids.has(String(n).toLowerCase())).forEach(visit);
    };
    for (const [id, job] of Object.entries(jobs)) {
      if (job.uses) continue;
      const key = `${file}#${id}`;
      const perms = job.permissions ?? wf.permissions;
      // Unresolvable permissions (none at either level) count as every write scope.
      const isPublishing =
        producerKeys.has(key) ||
        writeScopes(perms).some((s) => PUBLISHING_SCOPES.includes(s)) ||
        (job.steps ?? []).some((s) => usesOf(s) === 'actions/create-github-app-token') ||
        secretsOf(job, wf).some((s) => s !== 'GITHUB_TOKEN');
      if (isPublishing) visit(id);
    }
  }

  for (const { file, wf } of wfs) {
    for (const [id, job] of Object.entries(wf.jobs ?? {})) {
      if (job.uses) continue;
      const key = `${file}#${id}`;
      const perms = job.permissions ?? wf.permissions;
      const isPublishing = publishing.has(key);
      // No permissions block anywhere: the default token, which may be write.
      const isCredential =
        isPublishing || writeScopes(perms).length > 0 || secretsOf(job, wf).some((s) => s !== 'GITHUB_TOKEN');
      if (isPublishing) findings.publishingJobs.push(key);
      if (isCredential) findings.credentialJobs.push(key);

      const steps = expandSteps(job.steps ?? [], actions);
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
        if (!isPublishing) continue;
        const flag = (why: string): void => {
          findings.publishingCache.push(`${where}: ${why}`);
        };
        const u = usesOf(s);
        if (isCacheStep(s)) flag(`uses ${u}`);
        else if (u === 'oven-sh/setup-bun') {
          if (!definitelyOn(w['no-cache'])) flag('needs no-cache: true');
        } else if (u === 'actions/setup-node') {
          if (!definitelyOff(w['package-manager-cache'])) flag('needs package-manager-cache: false');
          if (w.cache !== undefined || w['cache-dependency-path'] !== undefined) flag('must not set cache or cache-dependency-path');
        } else if (u === 'actions/setup-python') {
          if (w.cache !== undefined && w.cache !== '') flag('must not set cache');
        } else if (u === 'actions/setup-go') {
          if (!definitelyOff(w.cache)) flag('needs cache: false (on by default)');
        } else if (u === 'ruby/setup-ruby') {
          if (maybeOn(w['bundler-cache'])) flag('must not enable bundler-cache');
        } else if (u === 'astral-sh/setup-uv') {
          if (!definitelyOff(w['enable-cache'])) flag('needs enable-cache: false');
        } else if (u === './.github/actions/setup-env') {
          const mode = String(w.cache ?? 'false');
          if (mode !== 'false') flag(`has cache: ${mode}`);
        } else if (w.cache !== undefined && !definitelyOff(w.cache) && !LOCAL_ACTION.test(s.uses ?? '')) {
          flag('sets a cache input');
        }
      }
    }
  }

  for (const [name, action] of actions) {
    for (const s of action.runs?.steps ?? []) {
      if (!isCacheStep(s)) continue;
      if (String(s.with?.path ?? '').includes('node_modules')) findings.nodeModules.push(`.github/actions/${name}: ${s.name}`);
      if (s.with?.['restore-keys'] !== undefined) findings.prefixRestore.push(`.github/actions/${name}: ${s.name} (restore-keys)`);
    }
  }
  return findings;
}
