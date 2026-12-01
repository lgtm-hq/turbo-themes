// Shapes shared by the cache-safety detector modules (issues #1473, #1499).

export interface Manifest {
  bundles: Array<{ id?: string; workflow: string; artifact: string }>;
}

export interface Repo {
  /** Workflow file name -> YAML text. */
  workflows: Record<string, string>;
  /**
   * Local action directory, relative to the repository root and normalised
   * (`.github/actions/setup-env`, `tools/x`, `.` for the root) -> YAML text
   * of its action.yml or action.yaml.
   */
  actions: Record<string, string>;
  /** Parsed .github/pages-bundle-manifest.json, if any. */
  manifest?: Manifest;
}

export interface Findings {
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
  /** Jobs the detector cannot fully read, with the reason. */
  unanalysable: string[];
}

export interface Step {
  /** Kept as parsed; GitHub requires a string, but the parser does not check it. */
  id?: unknown;
  name?: string;
  /** Kept as parsed: a number, or an expression string. */
  'timeout-minutes'?: unknown;
  uses?: string;
  run?: unknown;
  if?: string;
  with?: Record<string, unknown>;
}

export interface Job {
  uses?: string;
  /** Kept as written; GitHub requires a string or a boolean, read here as text. */
  if?: string;
  /** Inputs of a reusable-workflow call. */
  with?: Record<string, unknown>;
  /** Job outputs: name -> expression text. */
  outputs?: Record<string, string>;
  /** Kept as parsed: a number, or an expression string. */
  'timeout-minutes'?: unknown;
  needs?: string | string[];
  permissions?: unknown;
  strategy?: unknown;
  /** `inherit`, or a mapping of secrets passed to a reusable workflow. */
  secrets?: unknown;
  steps?: Step[];
}

export interface Workflow {
  name?: string;
  permissions?: unknown;
  env?: unknown;
  defaults?: unknown;
  jobs?: Record<string, Job>;
}

export interface Action {
  inputs?: Record<string, { default?: unknown }>;
  runs?: { using?: string; steps?: Step[] };
}

/**
 * A step after local composites are expanded; `origin` is the composite chain.
 * `unresolved` says why a local action step could not be expanded.
 */
export interface FlatStep extends Step {
  origin: string[];
  unresolved?: string;
}
