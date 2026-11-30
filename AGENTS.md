# turbo-themes — Agent & Cloud Dev Guide

## Cursor Cloud specific instructions

`turbo-themes` is a multi-language theming library (design tokens →
CSS/TS/Python/Ruby/Swift artifacts) plus an Astro documentation/demo site. The primary
developer surface is the JS/TS workspace driven by **Bun**; Python (via `uv`) is only
used for linting, and Ruby/Swift are optional platform packages.

Standard commands live in `package.json` scripts and `CONTRIBUTING.md` — use those as
the source of truth. Notes below are non-obvious caveats for this environment.

### Toolchain (already installed in the snapshot)

- **Bun** is the primary package manager/runtime (pinned via `packageManager` in
  `package.json`). The `Dockerfile` must have exactly one unquoted
  `COPY --from=oven/bun:<semver>[-<variant>]@sha256:<64 hex>` line matching that pin.
  Node 22 is also present as a fallback.
- **uv** is required for `bun run lint` (`uv run lintro`) and is on `PATH`. Both `bun`
  and `uv` are added near the top of `~/.bashrc`.
- Ruby and Swift are **not** installed; the gem (`bundle`/`rake`) and Swift Package
  targets cannot be built/tested here without installing those toolchains. This does not
  affect the JS/TS product or docs site.

### Running / testing

- Dev server (docs + live theme selector): `cd apps/site && bun run dev` →
  http://localhost:4321/ . Run `bun run build` at the repo root first so the workspace
  packages the site imports are built.
- Unit tests: `bun run test` (Vitest, ~2200 tests with coverage).
- Lint: `bun run lint` (auto-creates its `uv` environment on first run, so the first
  invocation is slower).
- E2E: `bun run e2e` / `bun run e2e:smoke`. Playwright's `webServer` runs
  `bun run e2e:start`, which serves `apps/site/dist` on port **4173** and auto-runs the
  heavy `bun run e2e:prep` build only when `apps/site/dist/index.html` is missing (set
  `SKIP_PREP=1` to skip the prep build unconditionally). Set `PLAYWRIGHT_SKIP_SERVER=1`
  to use an externally managed server, or `SKIP_E2E=1` to disable E2E entirely.
- `PORT` moves both the server and the Playwright configs, e.g.
  `PORT=<free port> bun run e2e:smoke`. Outside CI Playwright reuses whatever already
  listens on the port, so check `lsof -i :4173` first: another checkout may have left a
  server there.
- Astro 7 backgrounds `astro preview` when it detects an AI agent; `e2e:start` passes
  `ASTRO_PREVIEW_BACKGROUND=0` (Astro's documented opt-out) so the server stays in the
  foreground (#1512). Do not drop it.

### Gotchas

- The Playwright browser binary (chromium headless shell) is installed via
  `bun run e2e:install` and cached in `~/.cache/ms-playwright` (persisted in the
  snapshot). If Playwright is upgraded and E2E complains about a missing browser, re-run
  `bun run e2e:install`.
- Astro may print a harmless "New version of Astro available" notice on startup; it does
  not break dev/build.
- CSS theme files under `assets/css/themes/` are git-ignored build artifacts generated
  by `bun run build`; do not commit them.
