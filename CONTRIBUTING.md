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
Playwright suite therefore runs isolated, on three levels:

1. **The browser** (#1516). Both Playwright configs launch Chromium with
   `isolatedLaunchOptions()` from `e2e/helpers/isolated-browser.ts`:
   - host-resolver rules under which no host name or IP address resolves except
     `localhost` and `127.0.0.1`;
   - `--no-proxy-server`;
   - `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`, because WebRTC
     contacts STUN servers by IP address without the resolver.

   Every context and page in that browser fails a third-party request at once with
   `net::ERR_NAME_NOT_RESOLVED`.

2. **The guard** (`e2e/helpers/launch-guard.ts`, `request-guard.ts`), installed by both
   configs with `enforceIsolatedLaunch()`, in the runner and in every worker:
   - A browser a spec launches itself gets the isolating arguments last. This covers its
     own `args`, `launchPersistentContext`, a package name built at runtime, and
     `test.use({ launchOptions })`. Any resolver, proxy or WebRTC IP-handling switch the
     caller passed is dropped first, whether it is spelled `--switch`, `-switch` or
     `/switch`.
   - Refused at once:
     - Firefox, WebKit, Electron, Android and remote browsers (`connect`,
       `connectOverCDP`);
     - launching outside a test;
     - a `--proxy*` switch, and a CDP `Target.createBrowserContext` with a proxy;
     - a new context, page or CDP session on an unisolated browser from a test or hook
       without an exception;
     - any launch, persistent-context, context, page or request-context option that can
       change where traffic goes, or that is not classified. Options are judged as
       Playwright will use them, after it merged in the project and `test.use` defaults.
       `e2e/helpers/option-classes.ts` lists the network-affecting options with their
       reasons (`proxy`, `clientCertificates`, `ignoreDefaultArgs`, `executablePath`,
       `channel`, `env`, `firefoxUserPrefs`, a non-local `baseURL`) and the safe ones.
       To use an option that is on neither list, classify it there.
       `third-party-isolation.spec.ts` reads the options Playwright's type definitions
       declare for these calls and fails when one is not classified, so a Playwright
       upgrade cannot add an unchecked option.
   - Node-side requests through Playwright are refused before any connection when they
     go to a non-local URL. This covers the `request` fixture, contexts made with
     `request.newContext`, `page.request`, `context.request` and `route.fetch()`. A URL
     is judged the way the URL parser will read it (tabs and line breaks removed, `\`
     read as `/`): one that starts with a scheme (`http:host`, `https:/host`) is the
     absolute URL the parser makes of it, and any other is local only if it keeps a
     test-server host against a base of every scheme. Redirects are followed by the
     guard, one checked hop at a time, by the Fetch standard's rules (method, body, body
     headers, `Authorization` across origins).
   - The guard reads Playwright internals (`_defaultLaunchOptions`, `Browser._options`
     and the client prototypes it patches). If a Playwright upgrade changes them, every
     project fails with a message that names the Playwright version.
3. **The fixtures.** `e2e/fixtures.ts` (shared with `examples/test-utils`) records who
   is running before any spec code runs. It then checks for every test that its browser
   was launched isolated, unless the test has an approved exception (and unisolated when
   it does). It also aborts any request that is not to the test server and fails the
   test if a third-party response still arrives.

- Site E2E (`playwright.config.ts`): import `test` from `e2e/fixtures.ts`.
- Examples (`examples/playwright.config.ts`): import `test` from `examples/test-utils`.
- A test that needs a host to reach a local port (for example the font-host blackhole)
  passes it as a loopback mapping to `isolatedLaunchOptions`; never add your own
  `--host-resolver-rules`.

Only two kinds of test run unisolated. Automatic fixtures snapshot the exception's
identity (project name, exact config file, exact spec path, tag) before any hook or spec
code runs, and the snapshot is never re-read from `test.info()`. Launch options never
grant an exception. So `test.use`, an added project, another config, a copied spec or a
spec that rewrites `test.info()` cannot claim one. Hooks (`beforeAll`, `afterAll`) never
have one.

- Project `chromium-baselines`, off Linux only: the `@visual` tests of
  `e2e/visual-regression.spec.ts` and `e2e/playground-visual.spec.ts`, whose macOS
  baselines were captured with the web fonts loaded (#839). On macOS and Windows these
  tests are in this project, not in `chromium`, so `--project=chromium` alone no longer
  runs them; use `--project=chromium-baselines` (or no `--project`) for the baseline
  screenshots. On Linux they run isolated in `chromium`.
- Project `external`, only with `RUN_EXTERNAL=1` (exactly `1`):
  `e2e/stackblitz.spec.ts`.

Specs use the `page` / `context` fixtures and do not open their own browser, context or
page (`newContext()`, `newPage()` on any receiver, including one called `context`,
`launch()`, `connect()`).

Every file that names `@playwright/*`, `playwright`, `playwright-core`, `puppeteer` or
`puppeteer-core` in any form (import, re-export, `require`, dynamic import, subpath)
must be listed in `ENTRY_POINTS` in `e2e/third-party-isolation.spec.ts` with its role:
isolating fixture, config, runner, helper (types and `expect` only), external, the audit
itself, or sample code (only `e2e/helpers/entry-point-samples.ts` and
`e2e/helpers/runtime-bypass-samples.ts`). `e2e/helpers/entry-points.ts` checks each
role, and the spec fails for an unlisted file or a listed file that no longer exists. It
also fails:

- a config that does not use the isolating launch options or declares another `testDir`;
- a listed file (other than an external suite) that opens its own browser, context or
  page. In the two sample files, string literals, template text and regular expressions
  are left out of the scan, but template `${…}` expressions and all other code are
  scanned;
- a workflow, package script or shell file that runs a Playwright browser command
  (`playwright screenshot`, `open`, `codegen`, ...) or launches a browser inline.

A suite that exists to reach third-party hosts must be opt-in and listed as external
with the reason. Today that is only `e2e/stackblitz.spec.ts` (StackBlitz,
`RUN_EXTERNAL=1`).

Accepted limits, not enforced by the browser, the guard or the fixtures:

- Node's own `fetch`, `http`, `net` or `dgram` called directly from a spec or helper.
- Deliberate tampering with the isolation itself: Playwright's private channel objects
  (for example `_channel.launch`), re-patching the prototypes the guard patches, or a
  spec's own fixtures or modules that mutate `TestInfo` or claim the identity recorder
  before the isolating fixtures do.
- Code that runs outside a Playwright test using these configs: a workflow step, a
  separately spawned script or another config. The audit flags the visible forms in
  workflows and scripts.

## Commits and PRs

- Use conventional commits (e.g., `feat:`, `fix:`, `docs:`)
- Features (`feat:`) and fixes (`fix:`) produce a release. A breaking change, marked
  `type!:` or with `BREAKING CHANGE` / `BREAKING-CHANGE` in the commit message, on any
  type, makes a minor release. Any other merge releases nothing and ships with the next
  release; that includes a docs-only change to the README shown on npm or PyPI. See
  [docs/RELEASE-TRAIN.md](docs/RELEASE-TRAIN.md).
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
