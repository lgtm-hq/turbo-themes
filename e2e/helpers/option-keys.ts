/**
 * Reads option names from Playwright's type definitions (#1516), so the
 * option classification can be checked against the installed version:
 * a Playwright upgrade that adds an option fails the test instead of
 * opening a hole. Names no browser-automation package; the caller passes
 * the text of `types.d.ts`.
 *
 * Parsing is bound to the requested declaration. It reads an interface's
 * own members, an inline `options` object type, or a plain reference to
 * another interface. Any other form (`Pick<…>`, `Omit<…>`, an intersection
 * or union, an interface that `extends` another, a missing declaration)
 * fails with a message naming the declaration; it never reads a different
 * declaration instead.
 */

/** Where an options object type is declared in `types.d.ts`, and options it must have. */
export type OptionsDeclaration = {
  /** Interface that declares the options, or the method that takes them. */
  readonly interface: string;
  /** Method whose `options` parameter has the options, if any. */
  readonly method?: string;
  /** Options that are part of the call's contract, to catch a wrong declaration. */
  readonly contract: readonly string[];
};

/**
 * Declarations of the options objects the isolation guard checks: launch,
 * persistent-context and server launch options, browser-context options,
 * page options and request-context options.
 */
export const OPTIONS_DECLARATIONS: Readonly<Record<string, OptionsDeclaration>> = {
  launch: { interface: 'LaunchOptions', contract: ['headless', 'args', 'proxy'] },
  launchPersistentContext: {
    interface: 'BrowserType',
    method: 'launchPersistentContext',
    contract: ['headless', 'args', 'viewport', 'baseURL', 'clientCertificates'],
  },
  launchServer: {
    interface: 'BrowserType',
    method: 'launchServer',
    contract: ['headless', 'port', 'wsPath'],
  },
  newContext: {
    interface: 'BrowserContextOptions',
    contract: ['viewport', 'baseURL', 'proxy', 'clientCertificates', 'storageState'],
  },
  newPage: {
    interface: 'Browser',
    method: 'newPage',
    contract: ['viewport', 'baseURL', 'proxy', 'clientCertificates'],
  },
  requestNewContext: {
    interface: 'APIRequest',
    method: 'newContext',
    contract: ['baseURL', 'extraHTTPHeaders', 'clientCertificates', 'maxRedirects'],
  },
};

/**
 * Removes comments, which contain braces in examples.
 *
 * @param text - Type definitions.
 * @returns The text without comments.
 */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/**
 * Index of the bracket that closes the one at `open`.
 *
 * @param text - Text.
 * @param open - Index of `{` or `(`.
 * @returns Index of the matching `}` or `)`, or -1.
 */
function closing(text: string, open: number): number {
  const pair = text[open] === '{' ? ['{', '}'] : ['(', ')'];
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === pair[0]) depth += 1;
    if (text[i] === pair[1]) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * The body of an interface: indexes of its braces.
 *
 * @param text - Type definitions without comments.
 * @param name - Interface name.
 * @returns Opening and closing brace indexes.
 */
function interfaceBody(text: string, name: string): [number, number] {
  const head = [' ', '<', '{']
    .map((next) => text.indexOf(`export interface ${name}${next}`))
    .filter((index) => index !== -1);
  if (head.length === 0) throw new Error(`options declaration not found: interface ${name}`);
  const start = Math.min(...head);
  // Skip generic parameters, whose defaults can hold braces (`<Unused = {}>`).
  let afterName = start + `export interface ${name}`.length;
  if (text[afterName] === '<') {
    let depth = 0;
    for (; afterName < text.length; afterName += 1) {
      if (text[afterName] === '<') depth += 1;
      if (text[afterName] === '>') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
  }
  const open = text.indexOf('{', afterName);
  if (/\bextends\b/.test(text.slice(start, open))) {
    throw new Error(`options type not understood: interface ${name} extends another type`);
  }
  const close = closing(text, open);
  if (close === -1) throw new Error(`options declaration not closed: interface ${name}`);
  return [open, close];
}

/**
 * Top-level property names of an object type body.
 *
 * @param text - Type definitions without comments.
 * @param open - Index of its `{`.
 * @param close - Index of its `}`.
 * @returns Property names.
 */
function members(text: string, open: number, close: number): string[] {
  const keys: string[] = [];
  let depth = 0;
  // Depth at the start of the current line: a property starts a line at
  // depth 1, even when its own type opens a brace.
  let lineDepth = 0;
  let line = '';
  for (let i = open; i <= close; i += 1) {
    const char = text[i];
    if (char === '\n') {
      const key = lineDepth === 1 ? /^\s*(\w+)\??\s*:/.exec(line)?.[1] : undefined;
      if (key !== undefined) keys.push(key);
      line = '';
      lineDepth = depth;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') depth -= 1;
    line += char;
  }
  return keys;
}

/**
 * Keys of the `options` parameter of a method of an interface.
 *
 * @param text - Type definitions without comments.
 * @param declaration - The interface and method.
 * @param method - Method name.
 * @returns Option names.
 */
function methodOptions(text: string, declaration: OptionsDeclaration, method: string): string[] {
  const name = `${declaration.interface}.${method}`;
  const [open, close] = interfaceBody(text, declaration.interface);
  // The method's declaration starts a line inside the interface.
  let at = text.indexOf(`${method}(`, open);
  while (at !== -1 && at < close && text.slice(text.lastIndexOf('\n', at) + 1, at).trim() !== '') {
    at = text.indexOf(`${method}(`, at + 1);
  }
  if (at === -1 || at > close) throw new Error(`options declaration not found: ${name}`);
  const paramsOpen = at + method.length;
  const paramsClose = closing(text, paramsOpen);
  const params = text.slice(paramsOpen + 1, paramsClose);
  const option = /(?:^|[,(\s])options\??\s*:\s*/.exec(params);
  if (option === null) throw new Error(`options declaration not found: ${name} has no options parameter`);
  const typeStart = paramsOpen + 1 + option.index + option[0].length;
  if (text[typeStart] === '{') {
    const typeEnd = closing(text, typeStart);
    if (/^\s*(?:,|$)/.test(text.slice(typeEnd + 1, paramsClose))) return members(text, typeStart, typeEnd);
  } else {
    const reference = /^([A-Za-z_]\w*)\s*(?:,|$)/.exec(text.slice(typeStart, paramsClose));
    if (reference?.[1] !== undefined) return optionKeys(text, { interface: reference[1], contract: [] });
  }
  const snippet = text.slice(typeStart, Math.min(paramsClose, typeStart + 60)).replace(/\s+/g, ' ');
  throw new Error(`options type not understood: ${name} options are \`${snippet}…\``);
}

/**
 * Lists the property names of one options object type.
 *
 * @param types - Text of `types.d.ts`.
 * @param declaration - Where the type is declared.
 * @returns Its top-level property names.
 */
export function optionKeys(types: string, declaration: OptionsDeclaration): string[] {
  const text = withoutComments(types);
  if (declaration.method !== undefined) return methodOptions(text, declaration, declaration.method);
  const [open, close] = interfaceBody(text, declaration.interface);
  return members(text, open, close);
}
