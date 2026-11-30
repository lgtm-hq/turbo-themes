/**
 * What "this theme has painted" means for E2E readiness (#1078).
 *
 * `data-theme`, the `<link>` href and even `link.sheet` can all name the new
 * theme before its stylesheet has applied: while a repointed link loads,
 * Chromium keeps the previous sheet in place, and `turbo-core.css` sets
 * catppuccin-mocha values on `:root`, so a page whose target sheet never
 * applied still shows a full set of tokens. Readiness therefore means the
 * painted result:
 *
 * 1. `data-theme` names the theme.
 * 2. A stylesheet whose own URL is `<theme>.css` is loaded, enabled and
 *    has media matching the current environment in `document.styleSheets`
 *    (the URL of the sheet, not of the link).
 * 3. That sheet's `[data-theme="<theme>"]` rule defines the checked tokens,
 *    and `:root` resolves to those values.
 * 4. An element styled with `var(--turbo-bg-base)` / `var(--turbo-text-primary)`
 *    computes to the sheet's colors.
 * 5. No colour transition is still running. Under reduced motion `site.css`
 *    shortens every transition to 0.01ms instead of removing it, so real
 *    elements keep the previous theme's colour until the next animation
 *    tick, after the tokens and the probe already match. That is the mixed
 *    state axe scanned in #1078.
 * 6. The real homepage elements the accessibility scans read and that
 *    follow the theme today (`.showcase-headline`, `.showcase-marquee-name`,
 *    `.showcase-marquee-swatch`) compute to the sheet's colors, when present.
 *    `body`, `h2` and other headings are not checked: under Noir they do not
 *    follow the theme yet (#1427). `e2e/theme-readiness.spec.ts` holds an
 *    expected-failure test for them that fails once #1427 lands.
 *
 * `inspectThemeApplication` is self-contained so Playwright can serialize it
 * into `page.evaluate` without closing over module locals.
 */

/** Result of inspecting whether a theme has been painted. */
export interface ThemeApplicationStatus {
  /** True when every check passed. */
  ok: boolean;
  /** Human-readable reasons the theme is not painted yet. */
  missing: string[];
}

/**
 * Inspects whether the document has painted the requested theme.
 *
 * Without `expectedTheme`, only requires `--turbo-bg-base` to resolve on
 * `:root`.
 *
 * @param expectedTheme - Theme id to require, if any
 * @returns Status with `ok` and the list of checks that failed
 */
export function inspectThemeApplication(expectedTheme?: string): ThemeApplicationStatus {
  const TOKENS = ['--turbo-bg-base', '--turbo-text-primary', '--turbo-brand-primary'];

  const toRgb = (value: string): string | null => {
    const v = value.trim().toLowerCase();
    const hex = v.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
    if (hex) {
      const h = hex[1].length === 3 ? hex[1].replace(/(.)/g, '$1$1') : hex[1];
      return [0, 2, 4].map((i) => Number.parseInt(h.slice(i, i + 2), 16)).join(',');
    }
    const rgb = v.match(/^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*(?:[,/]\s*([\d.]+%?)\s*)?\)$/);
    if (rgb) {
      if (rgb[4] !== undefined && rgb[4] !== '1' && rgb[4] !== '100%') {
        return null;
      }
      return [rgb[1], rgb[2], rgb[3]].map((c) => Math.round(Number(c))).join(',');
    }
    return null;
  };
  const sameColor = (a: string, b: string): boolean => {
    const left = toRgb(a);
    return left !== null && left === toRgb(b);
  };

  const missing: string[] = [];
  const root = document.documentElement;
  const rootStyle = getComputedStyle(root);

  if (!expectedTheme) {
    if (!rootStyle.getPropertyValue('--turbo-bg-base').trim()) {
      missing.push('--turbo-bg-base does not resolve on :root');
    }
    return { ok: missing.length === 0, missing };
  }

  const actualTheme = root.getAttribute('data-theme');
  if (actualTheme !== expectedTheme) {
    missing.push(`data-theme is "${actualTheme ?? '(unset)'}"`);
  }

  // The sheet's own URL, not the link href: a repointed link keeps serving
  // its previous sheet until the new one loads.
  const fileName = `/${expectedTheme}.css`;
  const sheet = Array.from(document.styleSheets).find((candidate) => {
    if (!candidate.href || candidate.disabled) return false;
    const media = candidate.media?.mediaText?.trim() ?? '';
    if (media && media !== 'all' && !window.matchMedia(media).matches) return false;
    try {
      return new URL(candidate.href).pathname.endsWith(fileName);
    } catch {
      return false;
    }
  });
  if (!sheet) {
    const loaded = Array.from(document.styleSheets)
      .map((candidate) => candidate.href)
      .filter((href): href is string => Boolean(href && /\/themes\//.test(href)));
    missing.push(
      `no loaded stylesheet with matching media for ${expectedTheme}.css (loaded theme sheets: ${loaded.join(', ') || 'none'})`
    );
    return { ok: false, missing };
  }

  const selector = `[data-theme="${expectedTheme}"]`;
  const expected: Record<string, string> = {};
  try {
    for (const rule of Array.from(sheet.cssRules)) {
      const styleRule = rule as CSSStyleRule;
      if (typeof styleRule.selectorText !== 'string' || !styleRule.selectorText.includes(selector)) continue;
      for (const prop of TOKENS) {
        const value = styleRule.style.getPropertyValue(prop).trim();
        if (value) expected[prop] = value;
      }
    }
  } catch {
    missing.push(`${expectedTheme}.css rules are not readable`);
    return { ok: false, missing };
  }

  for (const prop of TOKENS) {
    const want = expected[prop];
    if (!want) {
      missing.push(`${prop} is not defined for ${selector} in ${expectedTheme}.css`);
      continue;
    }
    const got = rootStyle.getPropertyValue(prop).trim();
    if (got !== want && !sameColor(got, want)) {
      missing.push(`:root ${prop} is "${got}", sheet has "${want}"`);
    }
  }

  // Painted check: an element styled with the theme tokens must compute to
  // the sheet's colors.
  const probe = document.createElement('div');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.cssText =
    'position:absolute;width:0;height:0;overflow:hidden;background-color:var(--turbo-bg-base);color:var(--turbo-text-primary)';
  (document.body ?? root).appendChild(probe);
  const painted = getComputedStyle(probe);
  const paintedBg = painted.backgroundColor;
  const paintedText = painted.color;
  probe.remove();
  if (expected['--turbo-bg-base'] && !sameColor(paintedBg, expected['--turbo-bg-base'])) {
    missing.push(`painted background is "${paintedBg}", expected ${expected['--turbo-bg-base']}`);
  }
  if (expected['--turbo-text-primary'] && !sameColor(paintedText, expected['--turbo-text-primary'])) {
    missing.push(`painted text is "${paintedText}", expected ${expected['--turbo-text-primary']}`);
  }

  // Transitions: an element mid-transition still shows the previous colour.
  if (typeof document.getAnimations === 'function') {
    const running = new Set<string>();
    for (const animation of document.getAnimations()) {
      const property = (animation as Animation & { transitionProperty?: string }).transitionProperty;
      if (
        typeof property === 'string' &&
        /color|background|border|outline|fill|stroke/.test(property) &&
        animation.playState !== 'finished' &&
        animation.playState !== 'idle'
      ) {
        running.add(property);
      }
    }
    if (running.size > 0) {
      missing.push(`colour transitions still running: ${Array.from(running).sort().join(', ')}`);
    }
  }

  // Real elements the scans read that follow the theme today (see 6 above).
  const REAL_ELEMENTS: Array<[selector: string, property: 'color' | 'backgroundColor', token: string]> = [
    ['.showcase-headline', 'color', '--turbo-text-primary'],
    ['.showcase-marquee-name', 'color', '--turbo-text-primary'],
    ['.showcase-marquee-swatch', 'backgroundColor', '--turbo-bg-base'],
  ];
  for (const [elementSelector, property, token] of REAL_ELEMENTS) {
    const element = document.querySelector(elementSelector);
    const want = expected[token];
    if (!element || !want) continue;
    const got = getComputedStyle(element)[property];
    if (!sameColor(got, want)) {
      missing.push(`${elementSelector} ${property === 'color' ? 'text' : 'background'} is "${got}", expected ${want}`);
    }
  }

  return { ok: missing.length === 0, missing };
}
