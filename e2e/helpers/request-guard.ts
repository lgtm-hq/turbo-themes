import {
  type Call,
  drift,
  exempt,
  isObject,
  patchPrototypeOf,
  refusal,
  withDefaults,
  wrap,
} from './guard-core';
import { isLocalUrl } from './isolated-browser';
import { checkOptions } from './option-classes';

/**
 * Node-side request isolation (#1516). Requests from the `request`
 * fixture, contexts from `request.newContext`, `page.request`,
 * `context.request` and `route.fetch()` all go through
 * `APIRequestContext._innerFetch`; a non-local URL is refused there before
 * any connection. Redirects are followed here, one hop at a time, so every
 * hop is checked, with the Fetch standard's rules: 301 and 302 turn a POST
 * into a GET without a body, 303 turns any method but GET and HEAD into a
 * GET without a body, 307 and 308 keep the method and body; the
 * request-body headers go with the body, and `Authorization` is dropped
 * when the origin changes.
 */

/** Statuses that redirect. */
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Headers that describe a request body (Fetch "request-body-header names", plus length). */
const BODY_HEADERS = new Set([
  'content-encoding',
  'content-language',
  'content-location',
  'content-type',
  'content-length',
]);

/** Options that describe the request itself; everything else is passed on. */
const REQUEST_KEYS = new Set([
  'url',
  'request',
  'method',
  'headers',
  'data',
  'form',
  'multipart',
  'params',
  'maxRedirects',
]);

/** The parts of an API response the redirect loop reads. */
interface ResponseLike {
  status: () => number;
  headers: () => Record<string, string>;
  url: () => string;
  dispose: () => Promise<void>;
}

/**
 * Narrows a fetch result to an API response.
 *
 * @param value - What `_innerFetch` returned.
 * @returns True for an API response.
 */
function isResponseLike(value: unknown): value is ResponseLike {
  return (
    isObject(value) &&
    ['status', 'headers', 'url', 'dispose'].every((key) => typeof value[key] === 'function')
  );
}

/**
 * Calls a method of the intercepted request, if there is one.
 *
 * @param options - `_innerFetch` options.
 * @param method - `url`, `method`, `headers` or `postDataBuffer`.
 * @returns What the method returned, or undefined without a request.
 */
function fromRequest(options: Record<string | symbol, unknown>, method: string): unknown {
  const request = options.request;
  if (!isObject(request)) return undefined;
  const fn = request[method];
  if (typeof fn !== 'function') throw drift(`Request.${method}() is missing`);
  return Reflect.apply(fn, request, []);
}

/**
 * Headers without the given names, compared case-insensitively.
 *
 * @param headers - Header map.
 * @param drop - Lower-case names to remove.
 * @returns A new header map.
 */
function without(headers: Record<string, string>, drop: ReadonlySet<string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !drop.has(name.toLowerCase()))
  );
}

/**
 * The request a fetch makes, resolved from its options and, for
 * `route.fetch()` without overrides, from the intercepted request.
 *
 * @param options - `_innerFetch` options.
 * @returns URL, method, headers and body options.
 */
function resolveRequest(options: Record<string | symbol, unknown>): {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
} {
  const url = typeof options.url === 'string' ? options.url : fromRequest(options, 'url');
  if (typeof url !== 'string') throw drift('a request-context fetch without a URL');
  const method = options.method ?? fromRequest(options, 'method') ?? 'GET';
  const headers = options.headers ?? fromRequest(options, 'headers') ?? {};
  if (typeof method !== 'string' || !isObject(headers)) {
    throw drift('a request-context fetch with an unreadable method or headers');
  }
  const own = { data: options.data, form: options.form, multipart: options.multipart };
  const hasOwnBody = Object.values(own).some((value) => value !== undefined);
  const postData = hasOwnBody ? undefined : fromRequest(options, 'postDataBuffer');
  return {
    url,
    method: method.toUpperCase(),
    headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, String(value)])),
    body: hasOwnBody ? own : postData ? { data: postData } : {},
  };
}

/**
 * Fetches with redirects followed here, so every hop is checked.
 *
 * @param options - `_innerFetch` options.
 * @param original - The original `_innerFetch`.
 * @returns The final response.
 */
async function guardedFetch(options: unknown, original: Call): Promise<unknown> {
  const first = isObject(options) ? options : {};
  let { url, method, headers, body } = resolveRequest(first);
  if (!isLocalUrl(url)) throw refusal(`request to ${url}`);
  const budget = typeof first.maxRedirects === 'number' ? first.maxRedirects : 20;
  if (budget === 0) return original(first);
  const passOn = Object.fromEntries(Object.entries(first).filter(([key]) => !REQUEST_KEYS.has(key)));
  let response = await original({ ...first, maxRedirects: 0 });
  for (let hop = 0; ; hop += 1) {
    if (!isResponseLike(response)) throw drift('APIRequestContext._innerFetch returned no response');
    const status = response.status();
    const location = response.headers().location;
    if (!REDIRECTS.has(status) || location === undefined) return response;
    if (hop >= budget) throw new Error('Max redirect count exceeded');
    const from = response.url();
    url = new URL(location, from).href;
    if (!isLocalUrl(url)) throw refusal(`redirect from ${from} to ${url}`);
    const changesToGet =
      ((status === 301 || status === 302) && method === 'POST') ||
      (status === 303 && method !== 'GET' && method !== 'HEAD');
    if (changesToGet) {
      method = 'GET';
      body = {};
      headers = without(headers, BODY_HEADERS);
    }
    if (new URL(url).origin !== new URL(from).origin) headers = without(headers, new Set(['authorization']));
    await response.dispose();
    response = await original({ ...passOn, url, method, headers, ...body, maxRedirects: 0 });
  }
}

/**
 * Patches `APIRequestContext` (the class of every request context).
 *
 * @param requestContext - Any request context.
 */
export function guardRequestContext(requestContext: unknown): void {
  patchPrototypeOf(requestContext, 'APIRequestContext', (proto) => {
    wrap(proto, '_innerFetch', async (_self, [options], original) =>
      exempt() ? original(options) : guardedFetch(options, original)
    );
  });
}

/**
 * Patches `APIRequest` (the `request` export): context options and the
 * contexts it creates.
 *
 * @param request - The `request` export of the Playwright test package.
 */
export function guardApiRequest(request: object): void {
  patchPrototypeOf(request, 'APIRequest', (proto) => {
    wrap(proto, 'newContext', async (self, args, original) => {
      if (!exempt()) {
        const playwright: unknown = Reflect.get(self, '_playwright');
        if (!isObject(playwright)) throw drift('APIRequest._playwright is missing');
        checkOptions(
          await withDefaults(playwright, 'runBeforeCreateRequestContext', args[0]),
          'request.newContext'
        );
      }
      const requestContext = await original(...args);
      guardRequestContext(requestContext);
      return requestContext;
    });
  });
}
