#!/usr/bin/env node
/* SPDX-License-Identifier: MIT */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { variants } from '@rose-pine/palette';

import { escapeString, isValidIdentifier, stateTextOverrides } from './format-utils.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

// Read package version for source metadata
const rosePinePackageJson = JSON.parse(
  fs.readFileSync(path.join(projectRoot, 'node_modules', '@rose-pine', 'palette', 'package.json'), 'utf8')
);
const rosePineVersion = rosePinePackageJson.version;

function rpColor(name, variant) {
  const color = variant.colors[name];
  if (!color) return undefined;
  // Normalize hex string - strip leading '#' if present before adding one
  const hex = color.hex.replace(/^#/, '');
  return `#${hex}`;
}

function buildTokens(variant) {
  // Map Rosé Pine canonical keys to our token model
  const bgBase = rpColor('base', variant) ?? '#111111';
  const bgSurface = rpColor('surface', variant) ?? bgBase;
  const bgOverlay = rpColor('overlay', variant) ?? bgSurface;
  const textPrimary = rpColor('text', variant) ?? '#ffffff';
  const textSecondary = rpColor('subtle', variant) ?? textPrimary;
  const brandPrimary = rpColor('iris', variant) ?? textPrimary;

  return {
    background: { base: bgBase, surface: bgSurface, overlay: bgOverlay },
    text: { primary: textPrimary, secondary: textSecondary, inverse: bgBase },
    brand: { primary: brandPrimary },
    state: {
      info: rpColor('foam', variant) ?? brandPrimary,
      success: rpColor('pine', variant) ?? '#22c55e',
      warning: rpColor('gold', variant) ?? '#facc15',
      danger: rpColor('love', variant) ?? '#ef4444',
      ...stateTextOverrides(
        {
          info: rpColor('foam', variant) ?? brandPrimary,
          success: rpColor('pine', variant) ?? '#22c55e',
          warning: rpColor('gold', variant) ?? '#facc15',
          danger: rpColor('love', variant) ?? '#ef4444',
        },
        bgBase,
        textPrimary,
      ),
    },
    border: { default: rpColor('highlightMed', variant) ?? '#e5e7eb' },
    accent: { link: rpColor('iris', variant) ?? brandPrimary },
    typography: {
      fonts: {
        sans: 'Inter, ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial, "Apple Color Emoji", "Segoe UI Emoji"',
        mono: 'JetBrains Mono, ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
      },
      webFonts: [
        'https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&display=swap',
        'https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;600;700&display=swap',
      ],
    },
    content: {
      heading: {
        // Map headings to distinctive accent hues: h1=pine, h2=iris, h3=foam, h4=gold, h5=rose, h6=love
        h1: rpColor('pine', variant) ?? textPrimary,
        h2: rpColor('iris', variant) ?? textPrimary,
        h3: rpColor('foam', variant) ?? textPrimary,
        h4: rpColor('gold', variant) ?? textPrimary,
        h5: rpColor('rose', variant) ?? textPrimary,
        h6: rpColor('love', variant) ?? textPrimary,
      },
      body: { primary: textPrimary, secondary: textSecondary },
      link: { default: rpColor('iris', variant) ?? brandPrimary },
      selection: { fg: textPrimary, bg: rpColor('highlightHigh', variant) ?? bgSurface },
      blockquote: {
        border: rpColor('highlightHigh', variant) ?? textSecondary,
        fg: textPrimary,
        bg: bgSurface,
      },
      codeInline: { fg: textPrimary, bg: rpColor('overlay', variant) ?? bgSurface },
      codeBlock: { fg: textPrimary, bg: rpColor('overlay', variant) ?? bgSurface },
      table: {
        border: rpColor('highlightHigh', variant) ?? textSecondary,
        stripe: rpColor('overlay', variant) ?? bgSurface,
        theadBg: rpColor('highlightMed', variant) ?? bgSurface,
      },
    },
  };
}

function buildPackage() {
  const flavors = [];
  // Rosé Pine publishes a single badge icon shared by all variants.
  const iconMap = {
    main: '/assets/img/rose-pine.png',
    moon: '/assets/img/rose-pine.png',
    dawn: '/assets/img/rose-pine.png',
  };
  // Sort variant keys for deterministic output
  const sortedKeys = Object.keys(variants).sort();
  for (const key of sortedKeys) {
    const variant = variants[key];
    // dawn is light, main and moon are dark
    const isDark = key !== 'dawn';
    const id = variant.id; // e.g., 'rose-pine', 'rose-pine-moon', 'rose-pine-dawn'
    flavors.push({
      id,
      label: variant.name,
      vendor: 'rose-pine',
      appearance: isDark ? 'dark' : 'light',
      iconUrl: iconMap[key] ?? undefined,
      tokens: buildTokens(variant),
    });
  }
  return {
    id: 'rose-pine',
    name: 'Rosé Pine (synced)',
    homepage: 'https://rosepinetheme.com/',
    license: {
      spdx: 'MIT',
      url: 'https://github.com/rose-pine/rose-pine-theme/blob/main/license',
      copyright: 'Rosé Pine',
    },
    source: {
      package: '@rose-pine/palette',
      version: rosePineVersion,
      repository: 'https://github.com/rose-pine/palette',
    },
    flavors,
  };
}

// Repository-relative, so the formatter launch below is a literal command.
const OUT_FILE = 'src/themes/packs/rose-pine.synced.ts';
const outPath = path.join(projectRoot, OUT_FILE);

// Ensure output directory exists
fs.mkdirSync(path.dirname(outPath), { recursive: true });

const pkg = buildPackage();

// Generate properly formatted TypeScript content
function formatObject(obj, indent = 0) {
  const spaces = '  '.repeat(indent);
  if (Array.isArray(obj)) {
    if (obj.length === 0) return '[]';
    const items = obj.map((item) => `${spaces}  ${formatObject(item, indent + 1)}`).join(',\n');
    return `[\n${items},\n${spaces}]`;
  } else if (obj && typeof obj === 'object') {
    const entries = Object.entries(obj);
    if (entries.length === 0) return '{}';
    const items = entries
      .map(([key, value]) => {
        const formattedValue = formatObject(value, indent + 1);
        // Quote keys that aren't valid identifiers (e.g., contain hyphens)
        const formattedKey = isValidIdentifier(key) ? key : `'${escapeString(key)}'`;
        return `${spaces}  ${formattedKey}: ${formattedValue}`;
      })
      .join(',\n');
    return `{\n${items},\n${spaces}}`;
  } else if (typeof obj === 'string') {
    return `'${escapeString(obj)}'`;
  } else {
    return String(obj);
  }
}

const rawContent = `import type { ThemePackage } from '../types.js';

/**
 * Rosé Pine theme - All natural pine, faux fur and a bit of soho vibes
 * Auto-synced from @rose-pine/palette
 * @see https://rosepinetheme.com/
 * @license MIT
 *
 * DO NOT EDIT MANUALLY - regenerate with: node scripts/sync-rose-pine.mjs
 */
export const rosePineSynced: ThemePackage = ${formatObject(pkg)} as const;
`;

// Write file first, then format with the repo-pinned oxfmt devDependency.
// Must be an environment-independent formatter that fails loudly: silently
// skipping formatting commits differently-quoted output and breaks the
// theme-sync determinism check (issue #651).
fs.writeFileSync(outPath, rawContent, 'utf8');
execFileSync('bunx', ['oxfmt', '--ignore-path=.gitignore', OUT_FILE], {
  cwd: projectRoot,
  stdio: 'inherit',
});

console.log(`Wrote ${outPath}`);
