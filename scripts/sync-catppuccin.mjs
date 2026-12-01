#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
/* SPDX-License-Identifier: MIT */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { flavors as catFlavors } from '@catppuccin/palette';

import { escapeString, isValidIdentifier, stateTextOverrides } from './format-utils.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

// Read package version for source metadata
const catppuccinPackageJson = JSON.parse(
  fs.readFileSync(path.join(projectRoot, 'node_modules', '@catppuccin', 'palette', 'package.json'), 'utf8')
);
const catppuccinVersion = catppuccinPackageJson.version;

function catColor(name, flavor) {
  const entry = flavor.colorEntries.find(([n]) => n === name);
  return entry ? entry[1].hex : undefined;
}

function buildTokens(flavor) {
  // Map Catppuccin canonical keys to our token model heuristically
  // Using Latte defaults for light and Mocha/Frappe for dark as guidance
  const bgBase = catColor('base', flavor) ?? '#111111';
  const bgSurface = catColor('mantle', flavor) ?? bgBase;
  const bgOverlay = catColor('crust', flavor) ?? bgSurface;
  const textPrimary = catColor('text', flavor) ?? '#ffffff';
  const textSecondary = catColor('subtext0', flavor) ?? textPrimary;
  const brandPrimary = catColor('blue', flavor) ?? catColor('sapphire', flavor) ?? textPrimary;
  return {
    background: { base: bgBase, surface: bgSurface, overlay: bgOverlay },
    text: { primary: textPrimary, secondary: textSecondary, inverse: bgBase },
    brand: { primary: brandPrimary },
    state: {
      info: catColor('sky', flavor) ?? brandPrimary,
      success: catColor('green', flavor) ?? '#22c55e',
      warning: catColor('yellow', flavor) ?? '#facc15',
      danger: catColor('red', flavor) ?? '#ef4444',
      ...stateTextOverrides(
        {
          info: catColor('sky', flavor) ?? brandPrimary,
          success: catColor('green', flavor) ?? '#22c55e',
          warning: catColor('yellow', flavor) ?? '#facc15',
          danger: catColor('red', flavor) ?? '#ef4444',
        },
        bgBase,
        textPrimary,
      ),
    },
    border: { default: catColor('overlay0', flavor) ?? '#e5e7eb' },
    accent: { link: catColor('blue', flavor) ?? brandPrimary },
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
        // Map headings to distinctive accent hues similar to Dracula’s approach
        h1: catColor('green', flavor) ?? textPrimary,
        h2: catColor('blue', flavor) ?? textPrimary,
        h3: catColor('sapphire', flavor) ?? catColor('sky', flavor) ?? textPrimary,
        h4: catColor('yellow', flavor) ?? textPrimary,
        h5: catColor('mauve', flavor) ?? catColor('purple', flavor) ?? textPrimary,
        h6: catColor('red', flavor) ?? textPrimary,
      },
      body: { primary: textPrimary, secondary: textSecondary },
      link: { default: catColor('blue', flavor) ?? brandPrimary },
      selection: { fg: textPrimary, bg: catColor('overlay1', flavor) ?? bgSurface },
      blockquote: {
        border: catColor('overlay1', flavor) ?? textSecondary,
        fg: textPrimary,
        bg: bgSurface,
      },
      codeInline: { fg: textPrimary, bg: catColor('surface0', flavor) ?? bgSurface },
      codeBlock: { fg: textPrimary, bg: catColor('surface0', flavor) ?? bgSurface },
      table: {
        border: catColor('overlay1', flavor) ?? textSecondary,
        stripe: catColor('surface0', flavor) ?? bgSurface,
        theadBg: catColor('surface1', flavor) ?? bgSurface,
      },
    },
  };
}

function buildPackage() {
  const flavors = [];
  for (const [key, flavor] of Object.entries(catFlavors)) {
    const isDark = flavor.dark;
    const id = `catppuccin-${key.toLowerCase()}`;
    // Upstream publishes logo exports only for Latte and Macchiato;
    // Frappé and Mocha reuse the Macchiato (dark) logo.
    const iconMap = {
      latte: '/assets/img/catppuccin-logo-latte.png',
      mocha: '/assets/img/catppuccin-logo-macchiato.png',
      frappe: '/assets/img/catppuccin-logo-macchiato.png',
      macchiato: '/assets/img/catppuccin-logo-macchiato.png',
    };
    flavors.push({
      id,
      label: `Catppuccin ${flavor.name}`,
      vendor: 'catppuccin',
      appearance: isDark ? 'dark' : 'light',
      iconUrl: iconMap[key.toLowerCase()] ?? undefined,
      tokens: buildTokens(flavor),
    });
  }
  return {
    id: 'catppuccin',
    name: 'Catppuccin (synced)',
    homepage: 'https://catppuccin.com/palette/',
    license: {
      spdx: 'MIT',
      url: 'https://github.com/catppuccin/catppuccin/blob/main/LICENSE',
      copyright: 'Catppuccin',
    },
    source: {
      package: '@catppuccin/palette',
      version: catppuccinVersion,
      repository: 'https://github.com/catppuccin/palette',
    },
    flavors,
  };
}

// Repository-relative, so the formatter launch below is a literal command.
const OUT_FILE = 'src/themes/packs/catppuccin.synced.ts';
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
 * Catppuccin theme - Soothing pastel theme for the high-spirited
 * Auto-synced from @catppuccin/palette
 * @see https://catppuccin.com/palette/
 * @license MIT
 *
 * DO NOT EDIT MANUALLY - regenerate with: node scripts/sync-catppuccin.mjs
 */
export const catppuccinSynced: ThemePackage = ${formatObject(pkg)} as const;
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
