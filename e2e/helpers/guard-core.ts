import { exceptionOf } from './unisolated-projects';

/**
 * Shared plumbing of the isolation guard (#1516): who is running, errors,
 * and patching Playwright's client prototypes. Used by `launch-guard.ts`
 * (launches, browsers, contexts) and `request-guard.ts` (Node-side
 * requests). Names no browser-automation package.
 */

export type Call = (...args: unknown[]) => Promise<unknown>;
export type Around = (self: object, args: unknown[], original: Call) => Promise<unknown>;

/** What the guard needs from the running Playwright. */
interface Runtime {
  /** `test.info` bound once at install, so a spec cannot replace it. */
  readonly currentTest: () => object;
  /** Installed Playwright version, for drift messages. */
  readonly version: string;
}

let runtime: Runtime | undefined;

/**
 * Sets the runtime once per process.
 *
 * @param value - What the configs pass in.
 */
export function setRuntime(value: Runtime): void {
  runtime ??= value;
}

/**
 * Narrows a value to a non-null object.
 *
 * @param value - Any value.
 * @returns True for an object.
 */
export function isObject(value: unknown): value is Record<string | symbol, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Narrows a value to an array of strings.
 *
 * @param value - Any value.
 * @returns True for a string array.
 */
export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/**
 * The error for Playwright internals that changed shape.
 *
 * @param what - What is missing or different.
 * @returns An error naming the Playwright version.
 */
export function drift(what: string): Error {
  return new Error(
    `Playwright ${runtime?.version ?? '(unknown version)'}: ${what}. Third-party isolation ` +
      '(#1516) depends on it; update e2e/helpers/launch-guard.ts for this Playwright version.'
  );
}

/**
 * The error for something isolation does not allow.
 *
 * @param what - What was refused.
 * @returns An error that says why.
 */
export function refusal(what: string): Error {
  return new Error(`${what}: refused, it cannot be isolated from third-party hosts (#1516)`);
}

/**
 * The running test or hook's `TestInfo` object, or undefined outside one.
 * Only its identity is used; its fields are never read here.
 *
 * @returns The current `TestInfo`.
 */
export function currentInfo(): object | undefined {
  if (runtime === undefined) throw drift('the isolation guard was not set up');
  try {
    return runtime.currentTest();
  } catch (err: unknown) {
    // test.info() throws outside a running test or hook; that is an answer here.
    if (err instanceof Error) return undefined;
    throw err;
  }
}

/**
 * Whether the running test has an approved exception, from the identity
 * snapshots the isolating fixtures recorded (`unisolated-projects.ts`).
 *
 * @returns True when isolation is not enforced for this call.
 */
export function exempt(): boolean {
  return exceptionOf(currentInfo()) !== undefined;
}

/**
 * Replaces a method on a prototype with `around`.
 *
 * @param proto - Prototype to patch.
 * @param name - Method name.
 * @param around - New body; receives the original bound to `this`.
 * @param optional - Skip silently when the method does not exist.
 */
export function wrap(
  proto: Record<string | symbol, unknown>,
  name: string,
  around: Around,
  optional = false
): void {
  const original = proto[name];
  if (typeof original !== 'function') {
    if (optional) return;
    throw drift(`${name}() is missing`);
  }
  proto[name] = async function (this: object, ...args: unknown[]): Promise<unknown> {
    return around(this, args, (...callArgs) => Reflect.apply(original, this, callArgs));
  };
}

/**
 * Patches the prototype of an instance once, marking it so a second copy
 * of this module does not patch it again.
 *
 * @param instance - An instance of the class to patch.
 * @param kind - Class name, for the mark and messages.
 * @param patch - Applies the wrappers.
 */
export function patchPrototypeOf(
  instance: unknown,
  kind: string,
  patch: (proto: Record<string | symbol, unknown>) => void
): void {
  const proto: unknown = isObject(instance) ? Object.getPrototypeOf(instance) : undefined;
  if (!isObject(proto)) throw drift(`${kind} has no prototype`);
  const mark = Symbol.for(`turbo-themes.isolation.${kind}`);
  if (proto[mark] === true) return;
  patch(proto);
  Object.defineProperty(proto, mark, { value: true });
}

/**
 * The options Playwright will really use: a copy of the caller's options
 * after Playwright's own client hook merged the defaults of the project and
 * `test.use` into it (`runBeforeCreateBrowserContext`,
 * `runBeforeCreateRequestContext`). The hook only fills in missing keys.
 *
 * @param owner - Object whose `_instrumentation` runs the hook.
 * @param hook - Hook name.
 * @param options - Caller's options.
 * @returns The merged copy.
 */
export async function withDefaults(
  owner: object,
  hook: 'runBeforeCreateBrowserContext' | 'runBeforeCreateRequestContext',
  options: unknown
): Promise<Record<string | symbol, unknown>> {
  const instrumentation: unknown = Reflect.get(owner, '_instrumentation');
  const run: unknown = isObject(instrumentation) ? instrumentation[hook] : undefined;
  if (typeof run !== 'function') throw drift(`_instrumentation.${hook}() is missing`);
  const copy = { ...(isObject(options) ? options : {}) };
  await Reflect.apply(run, instrumentation, [copy]);
  return copy;
}
