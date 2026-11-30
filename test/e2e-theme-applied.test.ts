import { afterEach, describe, expect, it, vi } from 'vitest';

import { inspectThemeApplication } from '../e2e/helpers/theme-paint';

const LIGHT = {
  '--turbo-bg-base': '#ffffff',
  '--turbo-text-primary': '#363636',
  '--turbo-brand-primary': '#00d1b2',
};
// turbo-core.css puts catppuccin-mocha values on :root.
const CORE_DEFAULTS = {
  '--turbo-bg-base': '#1e1e2e',
  '--turbo-text-primary': '#cdd6f4',
  '--turbo-brand-primary': '#89b4fa',
};

interface FakeSheet {
  href: string;
  disabled?: boolean;
  tokens?: Record<string, string>;
  selector?: string;
}

interface PageState {
  dataTheme: string | null;
  sheets: FakeSheet[];
  rootTokens: Record<string, string>;
  painted: { backgroundColor: string; color: string };
}

/**
 * Installs a fake document state: data-theme, loaded stylesheets, the
 * tokens `:root` resolves, and what an element styled with them computes.
 *
 * @param state - Page state to fake
 */
function installPage(state: PageState): void {
  if (state.dataTheme === null) {
    document.documentElement.removeAttribute('data-theme');
  } else {
    document.documentElement.setAttribute('data-theme', state.dataTheme);
  }
  const sheets = state.sheets.map((sheet) => ({
    href: sheet.href,
    disabled: sheet.disabled ?? false,
    cssRules: [
      {
        selectorText: sheet.selector ?? `[data-theme="${themeFromHref(sheet.href)}"]`,
        style: { getPropertyValue: (prop: string): string => sheet.tokens?.[prop] ?? '' },
      },
    ],
  }));
  vi.spyOn(document, 'styleSheets', 'get').mockReturnValue(sheets as unknown as StyleSheetList);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
    if (el === document.documentElement) {
      return {
        getPropertyValue: (prop: string): string => state.rootTokens[prop] ?? '',
      } as CSSStyleDeclaration;
    }
    return state.painted as CSSStyleDeclaration;
  });
}

/**
 * Extracts the theme id from a theme stylesheet URL.
 *
 * @param href - Stylesheet URL
 * @returns Theme id
 */
function themeFromHref(href: string): string {
  return href.split('/').pop()?.replace(/\.css$/, '') ?? '';
}

const sheetUrl = (id: string): string => `http://127.0.0.1:4173/assets/css/themes/turbo/${id}.css`;
const lightPainted = { backgroundColor: 'rgb(255, 255, 255)', color: 'rgb(54, 54, 54)' };
const mochaPainted = { backgroundColor: 'rgb(30, 30, 46)', color: 'rgb(205, 214, 244)' };

afterEach(() => {
  vi.restoreAllMocks();
  document.documentElement.removeAttribute('data-theme');
});

describe('inspectThemeApplication', () => {
  it('passes when the theme sheet is loaded and its colors painted', () => {
    installPage({
      dataTheme: 'bulma-light',
      sheets: [{ href: sheetUrl('bulma-light'), tokens: LIGHT }],
      rootTokens: LIGHT,
      painted: lightPainted,
    });
    expect(inspectThemeApplication('bulma-light')).toEqual({ ok: true, missing: [] });
  });

  it('fails while the link still serves the previous sheet', () => {
    // data-theme and link href already say bulma-light; the only loaded
    // theme sheet is still mocha and :root shows turbo-core defaults.
    installPage({
      dataTheme: 'bulma-light',
      sheets: [{ href: sheetUrl('catppuccin-mocha'), tokens: CORE_DEFAULTS }],
      rootTokens: CORE_DEFAULTS,
      painted: mochaPainted,
    });
    const status = inspectThemeApplication('bulma-light');
    expect(status.ok).toBe(false);
    expect(status.missing.join('\n')).toContain('no loaded stylesheet for bulma-light.css');
    expect(status.missing.join('\n')).toContain('catppuccin-mocha.css');
  });

  it('fails when data-theme is set but no theme stylesheet remains (#1410)', () => {
    installPage({
      dataTheme: 'dracula',
      sheets: [],
      rootTokens: CORE_DEFAULTS,
      painted: mochaPainted,
    });
    const status = inspectThemeApplication('dracula');
    expect(status.ok).toBe(false);
    expect(status.missing).toEqual(['no loaded stylesheet for dracula.css (loaded theme sheets: none)']);
  });

  it('fails when the sheet is loaded but data-theme names another theme', () => {
    installPage({
      dataTheme: 'catppuccin-mocha',
      sheets: [{ href: sheetUrl('bulma-light'), tokens: LIGHT }],
      rootTokens: CORE_DEFAULTS,
      painted: mochaPainted,
    });
    const missing = inspectThemeApplication('bulma-light').missing.join('\n');
    expect(missing).toContain('data-theme is "catppuccin-mocha"');
    expect(missing).toContain(':root --turbo-bg-base is "#1e1e2e", sheet has "#ffffff"');
  });

  it('fails when the tokens resolve but the painted colors do not match', () => {
    installPage({
      dataTheme: 'bulma-light',
      sheets: [{ href: sheetUrl('bulma-light'), tokens: LIGHT }],
      rootTokens: LIGHT,
      painted: mochaPainted,
    });
    const missing = inspectThemeApplication('bulma-light').missing;
    expect(missing).toEqual([
      'painted background is "rgb(30, 30, 46)", expected #ffffff',
      'painted text is "rgb(205, 214, 244)", expected #363636',
    ]);
  });

  it('ignores a disabled sheet for the theme', () => {
    installPage({
      dataTheme: 'bulma-light',
      sheets: [{ href: sheetUrl('bulma-light'), tokens: LIGHT, disabled: true }],
      rootTokens: LIGHT,
      painted: lightPainted,
    });
    expect(inspectThemeApplication('bulma-light').ok).toBe(false);
  });

  it('fails when the sheet has no rule for the theme selector', () => {
    installPage({
      dataTheme: 'bulma-light',
      sheets: [{ href: sheetUrl('bulma-light'), tokens: LIGHT, selector: '.unrelated' }],
      rootTokens: LIGHT,
      painted: lightPainted,
    });
    const missing = inspectThemeApplication('bulma-light').missing;
    expect(missing).toContain('--turbo-bg-base is not defined for [data-theme="bulma-light"] in bulma-light.css');
  });

  it('without a theme id only requires --turbo-bg-base on :root', () => {
    installPage({ dataTheme: null, sheets: [], rootTokens: {}, painted: lightPainted });
    expect(inspectThemeApplication()).toEqual({
      ok: false,
      missing: ['--turbo-bg-base does not resolve on :root'],
    });

    vi.restoreAllMocks();
    installPage({ dataTheme: null, sheets: [], rootTokens: CORE_DEFAULTS, painted: mochaPainted });
    expect(inspectThemeApplication().ok).toBe(true);
  });
});
