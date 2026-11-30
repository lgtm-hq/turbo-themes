// The one structural check shared by the cache-safety detector modules.

/** A YAML or JSON mapping: an object that is not an array. */
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
