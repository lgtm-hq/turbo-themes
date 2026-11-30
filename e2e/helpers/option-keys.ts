/**
 * Reads option names from Playwright's type definitions (#1516), so the
 * option classification can be checked against the installed version:
 * a Playwright upgrade that adds an option fails the test instead of
 * opening a hole. Names no browser-automation package; the caller passes
 * the text of `types.d.ts`.
 */

/** Where an options object type is declared in `types.d.ts`. */
export type OptionsDeclaration =
  /** A named interface, such as `LaunchOptions`. */
  | { readonly interface: string }
  /** The inline type of the `options` parameter of a method of an interface. */
  | { readonly interface: string; readonly method: string };

/**
 * Declarations of the options objects the isolation guard checks: launch,
 * persistent-context and server launch options, browser-context options,
 * page options and request-context options.
 */
export const OPTIONS_DECLARATIONS: Readonly<Record<string, OptionsDeclaration>> = {
  launch: { interface: 'LaunchOptions' },
  launchPersistentContext: { interface: 'BrowserType', method: 'launchPersistentContext' },
  launchServer: { interface: 'BrowserType', method: 'launchServer' },
  newContext: { interface: 'BrowserContextOptions' },
  newPage: { interface: 'Browser', method: 'newPage' },
  requestNewContext: { interface: 'APIRequest', method: 'newContext' },
};

/**
 * Index of the opening brace of the options type.
 *
 * @param text - Type definitions without comments.
 * @param declaration - Where the type is declared.
 * @returns The index, or -1 when not found.
 */
function openingBrace(text: string, declaration: OptionsDeclaration): number {
  const head = [' {', '<'].map((next) => text.indexOf(`export interface ${declaration.interface}${next}`));
  const at = Math.min(...head.filter((index) => index !== -1));
  if (!Number.isFinite(at)) return -1;
  const body = text.indexOf('{', at);
  if (!('method' in declaration)) return body;
  // The method's declaration starts a line; its options parameter follows.
  let index = text.indexOf(`${declaration.method}(`, body);
  while (index !== -1 && text.slice(text.lastIndexOf('\n', index) + 1, index).trim() !== '') {
    index = text.indexOf(`${declaration.method}(`, index + 1);
  }
  if (index === -1) return -1;
  const param = text.indexOf('options?: {', index);
  return param === -1 ? -1 : param + 'options?: '.length;
}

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
 * Lists the property names of one options object type.
 *
 * @param types - Text of `types.d.ts`.
 * @param declaration - Where the type is declared.
 * @returns Its top-level property names.
 */
export function optionKeys(types: string, declaration: OptionsDeclaration): string[] {
  const text = withoutComments(types);
  const brace = openingBrace(text, declaration);
  const name = 'method' in declaration ? `${declaration.interface}.${declaration.method}` : declaration.interface;
  if (brace === -1) throw new Error(`options declaration not found: ${name}`);
  const keys: string[] = [];
  let depth = 0;
  // Depth at the start of the current line: a property of the options
  // object starts a line at depth 1, even when its own type opens a brace.
  let lineDepth = 0;
  let line = '';
  for (let i = brace; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\n') {
      const key = lineDepth === 1 ? /^\s*(\w+)\??\s*:/.exec(line)?.[1] : undefined;
      if (key !== undefined) keys.push(key);
      line = '';
      lineDepth = depth;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return keys;
    }
    line += char;
  }
  throw new Error(`options declaration not closed: ${name}`);
}
