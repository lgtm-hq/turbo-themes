# Contributing

Thanks for contributing! Please follow these guidelines to keep things smooth.

## Development setup

### Prerequisites

- **Bun** (recommended): 1.3+ - [Install Bun](https://bun.sh/docs/installation)
- **Node.js** (alternative): 22+ with npm
- **Ruby**: 3.3+ with Bundler (for gem build and Jekyll example)
- **uv**: Python package manager (required for linting) -
  [Install uv](https://docs.astral.sh/uv/getting-started/installation/)

  ```bash
  curl -LsSf https://astral.sh/uv/install.sh | sh
  ```

### Quick Start with Bun (Recommended)

```bash
# Install dependencies (5-10x faster than npm)
bun install
bundle install

# Build everything
bun run build           # TypeScript compilation
bun run build:themes    # Generate CSS themes

# Run the dev server
bun run serve           # Builds and serves with live reload
```

### Alternative: npm (if Bun is unavailable)

```bash
npm ci
bundle install
npm run build
npm run build:themes
npm run serve
```

### Build Commands

| Command                 | Description                                      |
| ----------------------- | ------------------------------------------------ |
| `bun run build`         | Compile TypeScript to JavaScript                 |
| `bun run build:themes`  | Generate CSS theme files in `assets/css/themes/` |
| `bun run build:ci:site` | Build Astro site for CI                          |
| `bun run serve`         | Build and serve with live reload                 |

**Note:** CSS theme files in `assets/css/themes/` are build artifacts and are
git-ignored. They are automatically generated during the build process and should not be
committed to version control.

### Available Rake tasks

This is a hybrid Bun/Ruby project (npm compatible). Rake tasks are available for
gem-related operations:

```bash
rake -T                 # List all available tasks
rake build              # Build the Ruby gem (includes Bun build)
rake build:npm          # Build JS package (TypeScript -> JavaScript) via Bun
rake build:gem          # Build Ruby gem specifically
rake clean              # Remove built artifacts (*.gem, dist/, _site/)
rake verify:gem         # Verify gem can be built successfully
rake verify:all         # Run all checks (lint, test, and build)
rake console            # Open IRB with the gem loaded for debugging
```

Most developers will use `bun run build:gem` which handles the full build process, but
Rake tasks are useful for gem-specific operations and are required by the RubyGems
publishing workflow.

## Testing and linting

```bash
# Run tests with coverage
bun run test

# Lint code
bun run lint        # ESLint for TypeScript
bun run stylelint   # Stylelint for CSS
bun run mdlint      # Markdownlint for docs

# Format code
bun run format      # Check formatting
bun run format:write # Auto-fix formatting
```

All commands work with both `bun run` and `npm run`.

### Browser tests: the local server

`bun run e2e` (and `e2e:smoke`, `e2e:a11y`, `examples:test`) start their own server with
`bun run e2e:start`, which serves `apps/site/dist` with `astro preview` in the
foreground and exits with the server's status. It runs `bun run e2e:prep` first only
when `apps/site/dist/index.html` is missing.

- `SKIP_PREP=1`: never run the prep build.
- `HOST` / `PORT`: where the server listens (default `127.0.0.1:4173`). The Playwright
  configs read the same `PORT`, so `PORT=<free port> bun run e2e:smoke` avoids a server
  another checkout left on 4173. Outside CI an existing server on the port is reused as
  is.
- `PLAYWRIGHT_SKIP_SERVER=1`: use a server you started yourself.
- `E2E_DIST_DIR`: serve another prebuilt directory (implies `SKIP_PREP`; used by
  `test/e2e-serve.test.ts`).
- `E2E_IGNORE_PREVIEW_LOCK=1`: allow a second server from a checkout that already runs
  one. It skips Astro's duplicate-server check, so use it only on purpose.

Astro 7 moves `astro preview` into the background when it detects an AI agent
(`CLAUDECODE=1` and similar), which made the command exit at once (#1512).
`scripts/e2e-serve.mjs` sets `ASTRO_PREVIEW_BACKGROUND=0`, Astro's documented opt-out,
to keep it in the foreground. It also refuses to start when the port is already in use.

### Browser tests and third-party hosts

CI blocks third-party hosts, and a blocked host can hang instead of failing. Every
Playwright suite therefore runs isolated, on two levels:

1. **The browser** (#1516). Both Playwright configs launch Chromium with
   `isolatedLaunchOptions()` from `e2e/helpers/isolated-browser.ts`: host-resolver rules
   under which no host name or IP address resolves except `localhost` and `127.0.0.1`.
   Every context and page in that browser, however a test opens it, fails a third-party
   request at once with `net::ERR_NAME_NOT_RESOLVED`. The configs also call
   `enforceIsolatedLaunch()`, so a browser a spec launches itself (its own `args`,
   `launchPersistentContext`, a package name built at runtime) gets the same rules, and
   Firefox, WebKit, a `proxy` and remote browsers (`connect`, `connectOverCDP`) are
   refused, because the rules cannot isolate them. Restoring Firefox or WebKit projects
   (#1341) needs a launch-level block for those browsers first.
2. **The fixture.** The test fixture aborts any request that is not to the test server
   and fails the test if a third-party response still arrives.

- Site E2E (`playwright.config.ts`): import `test` from `e2e/fixtures.ts`.
- Examples (`examples/playwright.config.ts`): import `test` from `examples/test-utils`.
- A test that needs a host to reach a local port (for example the font-host blackhole)
  passes it as a loopback mapping to `isolatedLaunchOptions`; never add your own
  `--host-resolver-rules`.

Only two projects launch unisolated, and the fixtures and
`e2e/third-party-isolation.spec.ts` fail any other project that does:

- `chromium-baselines`, off Linux only: the `@visual` tests of the baseline-screenshot
  specs (`visual-regression.spec.ts`, `playground-visual.spec.ts`), whose macOS
  baselines were captured with the web fonts loaded (#839). On Linux they run isolated.
- `external`, only with `RUN_EXTERNAL=1`: `e2e/stackblitz.spec.ts`.

Specs use the `page` / `context` fixtures and do not open their own browser, context or
page (`newContext()`, `newPage()` on anything but the fixture's `context`, `launch()`,
`connect()`).

Every file that names `@playwright/*`, `playwright`, `playwright-core`, `puppeteer` or
`puppeteer-core` in any form (import, re-export, `require`, dynamic import, subpath)
must be listed in `ENTRY_POINTS` in `e2e/third-party-isolation.spec.ts` with its role:
isolating fixture, config, runner, helper (types and `expect` only), external, the audit
itself, or its sample code. `e2e/helpers/entry-points.ts` checks each role, and the spec
fails for an unlisted file or a listed file that no longer exists. It also fails a
config that does not use the isolating launch options or declares another `testDir`, a
listed file (other than external suites and sample code) that opens its own browser,
context or page, and a workflow, package script or shell file that runs a Playwright
browser command (`playwright screenshot`, `open`, `codegen`, ...) or launches a browser
inline. A suite that exists to reach third-party hosts must be opt-in and listed as
external with the reason. Today that is only `e2e/stackblitz.spec.ts` (StackBlitz,
`RUN_EXTERNAL=1`).

## Commits and PRs

- Use conventional commits (e.g., `feat:`, `fix:`, `docs:`)
- Include a clear description and link to issues
- Ensure checks are green (lint, tests, typecheck if applicable)
- Be respectful and follow the Code of Conduct

## Reporting issues

- Use the templates under `.github/ISSUE_TEMPLATE/`
- Security issues: do not open public issues; see `SECURITY.md`

### Stylesheet linting

Run `bun install --frozen-lockfile` before `uv run lintro chk` so Stylelint can resolve
the pinned local presets. `bun run stylelint` runs the same configuration directly over
CSS and Sass sources.

The root configuration extends `stylelint-config-standard`; Sass files use
`stylelint-config-standard-scss` and `postcss-scss`. Tailwind directives are recognized
explicitly, while other unknown CSS at-rules remain errors. Generated build output, Sass
theme entries, and copied site assets are ignored; authored Sass and Tailwind examples
are linted. The legacy flavor picker in `src/scss/custom/_overrides.scss` may use one ID
per selector because these selectors target existing JavaScript/HTML hooks. Other styles
retain the zero-ID policy. The Sass preset replaces the CSS unknown-at-rule rule with
its Sass-aware counterpart.
