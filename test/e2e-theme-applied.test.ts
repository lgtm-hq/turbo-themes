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
  media?: string;
  unreadable?: boolean;
  tokens?: Record<string, string>;
  selector?: string;
}

interface PaintedColors {
  backgroundColor: string;
  color: string;
}

interface PageState {
  dataTheme: string | null;
  sheets: FakeSheet[];
  rootTokens: Record<string, string>;
  painted: PaintedColors;
  /** Real elements by class name and what they compute. */
  elements?: Record<string, PaintedColors>;
  /** `transitionProperty` of transitions still running. */
  runningTransitions?: string[];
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
  const rules = (sheet: FakeSheet): unknown[] => [
    {
      selectorText: sheet.selector ?? `[data-theme="${themeFromHref(sheet.href)}"]`,
      style: { getPropertyValue: (prop: string): string => sheet.tokens?.[prop] ?? '' },
    },
  ];
  const sheets = state.sheets.map((sheet) => ({
    href: sheet.href,
    disabled: sheet.disabled ?? false,
    media: { mediaText: sheet.media ?? '' },
    get cssRules(): unknown[] {
      if (sheet.unreadable) {
        throw new DOMException('Cannot access rules', 'SecurityError');
      }
      return rules(sheet);
    },
  }));
  vi.spyOn(document, 'styleSheets', 'get').mockReturnValue(sheets as unknown as StyleSheetList);
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) => ({ matches: query === 'screen' || query === 'all' }) as MediaQueryList
  );
  // happy-dom has no Web Animations API; Chromium does.
  Object.defineProperty(document, 'getAnimations', {
    configurable: true,
    value: (): Animation[] =>
      (state.runningTransitions ?? []).map(
        (transitionProperty) => ({ transitionProperty, playState: 'running' }) as unknown as Animation
      ),
  });

  document.body.replaceChildren();
  const realElements = new Map<Element, PaintedColors>();
  for (const [className, colors] of Object.entries(state.elements ?? {})) {
    const element = document.createElement('div');
    element.className = className;
    document.body.append(element);
    realElements.set(element, colors);
  }

  vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
    if (el === document.documentElement) {
      return {
        getPropertyValue: (prop: string): string => state.rootTokens[prop] ?? '',
      } as CSSStyleDeclaration;
    }
    return (realElements.get(el) ?? state.painted) as CSSStyleDeclaration;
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
  Reflect.deleteProperty(document, 'getAnimations');
  document.body.replaceChildren();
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
    expect(status.missing.join('\n')).toContain('no loaded stylesheet with matching media for bulma-light.css');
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
    expect(status.missing).toEqual(['no loaded stylesheet with matching media for dracula.css (loaded theme sheets: none)']);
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

  it('ignores a sheet whose media does not match, even when fallback tokens match', () => {
    // :root already resolves the target's values (identical-token fallback),
    // so only the media check can tell the print-only sheet is not applied.
    installPage({
      dataTheme: 'bulma-light',
      sheets: [{ href: sheetUrl('bulma-light'), tokens: LIGHT, media: 'print' }],
      rootTokens: LIGHT,
      painted: lightPainted,
    });
    const status = inspectThemeApplication('bulma-light');
    expect(status.ok).toBe(false);
    expect(status.missing.join('\n')).toContain('no loaded stylesheet with matching media for bulma-light.css');
  });

  it('accepts a sheet whose media matches', () => {
    installPage({
      dataTheme: 'bulma-light',
      sheets: [{ href: sheetUrl('bulma-light'), tokens: LIGHT, media: 'screen' }],
      rootTokens: LIGHT,
      painted: lightPainted,
    });
    expect(inspectThemeApplication('bulma-light').ok).toBe(true);
  });

  it('fails when the theme sheet rules are not readable', () => {
    installPage({
      dataTheme: 'bulma-light',
      sheets: [{ href: sheetUrl('bulma-light'), tokens: LIGHT, unreadable: true }],
      rootTokens: LIGHT,
      painted: lightPainted,
    });
    expect(inspectThemeApplication('bulma-light')).toEqual({
      ok: false,
      missing: ['bulma-light.css rules are not readable'],
    });
  });

  it('fails when :root tokens differ even though the painted colours match', () => {
    installPage({
      dataTheme: 'bulma-light',
      sheets: [{ href: sheetUrl('bulma-light'), tokens: LIGHT }],
      rootTokens: { ...LIGHT, '--turbo-brand-primary': '#89b4fa' },
      painted: lightPainted,
    });
    expect(inspectThemeApplication('bulma-light').missing).toEqual([
      ':root --turbo-brand-primary is "#89b4fa", sheet has "#00d1b2"',
    ]);
  });

  it('fails while a colour transition is still running', () => {
    installPage({
      dataTheme: 'bulma-light',
      sheets: [{ href: sheetUrl('bulma-light'), tokens: LIGHT }],
      rootTokens: LIGHT,
      painted: lightPainted,
      runningTransitions: ['color', 'background-color', 'transform'],
    });
    expect(inspectThemeApplication('bulma-light').missing).toEqual([
      'colour transitions still running: background-color, color',
    ]);
  });

  it('ignores running transitions that do not change colour', () => {
    installPage({
      dataTheme: 'bulma-light',
      sheets: [{ href: sheetUrl('bulma-light'), tokens: LIGHT }],
      rootTokens: LIGHT,
      painted: lightPainted,
      runningTransitions: ['transform', 'opacity'],
    });
    expect(inspectThemeApplication('bulma-light').ok).toBe(true);
  });

  it('fails when real marquee text keeps the previous theme colour (run 37178328398)', () => {
    // Tokens and probe are bulma-light; the marquee name still paints
    // mocha #cdd6f4 on the new #ffffff swatch.
    installPage({
      dataTheme: 'bulma-light',
      sheets: [{ href: sheetUrl('bulma-light'), tokens: LIGHT }],
      rootTokens: LIGHT,
      painted: lightPainted,
      elements: {
        'showcase-headline': lightPainted,
        'showcase-marquee-name': { backgroundColor: 'rgba(0, 0, 0, 0)', color: 'rgb(205, 214, 244)' },
        'showcase-marquee-swatch': lightPainted,
      },
    });
    expect(inspectThemeApplication('bulma-light').missing).toEqual([
      '.showcase-marquee-name text is "rgb(205, 214, 244)", expected #363636',
    ]);
  });

  it('passes when the real homepage elements show the theme', () => {
    installPage({
      dataTheme: 'bulma-light',
      sheets: [{ href: sheetUrl('bulma-light'), tokens: LIGHT }],
      rootTokens: LIGHT,
      painted: lightPainted,
      elements: {
        'showcase-headline': lightPainted,
        'showcase-marquee-name': lightPainted,
        'showcase-marquee-swatch': lightPainted,
      },
    });
    expect(inspectThemeApplication('bulma-light')).toEqual({ ok: true, missing: [] });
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
