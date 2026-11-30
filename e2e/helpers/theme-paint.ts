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
 * 2. A stylesheet whose own URL is `<theme>.css` is loaded and enabled in
 *    `document.styleSheets` (the URL of the sheet, not of the link).
 * 3. That sheet's `[data-theme="<theme>"]` rule defines the checked tokens,
 *    and `:root` resolves to those values.
 * 4. An element styled with `var(--turbo-bg-base)` / `var(--turbo-text-primary)`
 *    computes to the sheet's colors.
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
      `no loaded stylesheet for ${expectedTheme}.css (loaded theme sheets: ${loaded.join(', ') || 'none'})`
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

  return { ok: missing.length === 0, missing };
}
