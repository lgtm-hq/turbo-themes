# Turbo Themes - Bootstrap Example

A Bootstrap 5 + TypeScript example demonstrating theme integration with Turbo Themes.

## Features

- Bootstrap 5 with SCSS
- Turbo Themes CSS variables mapped to Bootstrap CSS variables
- Automatic light/dark mode detection
- Theme persistence in localStorage
- FOUC (Flash of Unstyled Content) prevention

## Quick Start

```bash
cd examples/bootstrap
bun install
bun run dev
```

Open [http://localhost:4177](http://localhost:4177) in your browser.

## Project Structure

```
bootstrap/
├── src/
│   ├── styles/
│   │   └── main.scss      # Bootstrap + Turbo integration
│   └── main.ts            # Theme switching logic
├── index.html
├── package.json
└── vite.config.ts
```

## How It Works

### SCSS Integration

The `main.scss` file loads Bootstrap's compiled CSS and maps Turbo Themes CSS variables
to Bootstrap's CSS variables:

```scss
@use 'bootstrap/dist/css/bootstrap';

:root {
  --bs-body-bg: var(--turbo-bg-base);
  --bs-body-color: var(--turbo-text-primary);
}

.btn-primary {
  --bs-btn-bg: var(--turbo-brand-primary);
  --bs-btn-border-color: var(--turbo-brand-primary);
}
```

It does not compile Bootstrap's Sass source: Bootstrap 5.3 calls color functions that
Dart Sass 2 removed.

### Light/Dark Mode

Bootstrap's `data-bs-theme` attribute is automatically set based on the selected theme:

```typescript
const LIGHT_THEMES = ['catppuccin-latte', 'github-light', 'bulma-light'];
const bsTheme = LIGHT_THEMES.includes(themeId) ? 'light' : 'dark';
document.documentElement.setAttribute('data-bs-theme', bsTheme);
```

## Build

```bash
bun run build
```

Output will be in the `dist/` directory.
