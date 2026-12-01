#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: version-update-script of lgtm-ci's reusable-release-version-pr.yml
# (#1526): rebuild the committed artifacts that embed the release version.
#
# lgtm-ci writes the version files (package.json, VERSION, Python, Ruby,
# Swift) and CHANGELOG.md before this runs. What only turbo-themes has is
# generated from package.json's version by the build: the three tokens.json
# files ($version and the $generated hash) and the JavaScript bundles that
# embed them. Every file this writes is listed once, in hook-allowed-paths
# of .github/workflows/release-version-pr.yml; the reusable refuses any
# other path, and test/release-version-update-hook.test.ts proves this
# writes exactly that list.
#
# Runs in the reusable's version-update-hook job, from the repository root:
# no secrets, no token, Bun and Node installed by the reusable,
# registry.npmjs.org as the only extra host.
#
# Environment variables (set by the reusable):
#   NEXT_VERSION          - The release version (X.Y.Z)
#   RELEASE_METADATA_PATH - Read-only release metadata (not needed here)
#
# Usage: NEXT_VERSION=1.2.3 ./scripts/ci/release-version-update-hook.sh

set -euo pipefail

: "${NEXT_VERSION:?NEXT_VERSION is required}"

fail() {
  echo "::error title=release-version-update-hook::$*" >&2
  exit 1
}

# The reusable already strips these; refuse rather than build with one.
for token_var in GH_TOKEN GITHUB_TOKEN; do
  if [[ -n "${!token_var:-}" ]]; then
    fail "${token_var} is set; this hook runs build code and must run without a token"
  fi
done

# The reusable runs the hook from the repository root.
if [[ ! -f package.json || ! -f bun.lock ]]; then
  fail "run from the repository root (package.json or bun.lock is missing in ${PWD})"
fi

# The build stamps package.json's version into every artifact. If lgtm-ci's
# updater did not write NEXT_VERSION there, the artifacts would carry the
# old version. jq is on every runner lgtm-ci supports; its updaters use it.
package_version="$(jq -r '.version' package.json)"
if [[ "${package_version}" != "${NEXT_VERSION}" ]]; then
  fail "package.json has version ${package_version}, expected ${NEXT_VERSION} from lgtm-ci's node updater"
fi

# Lifecycle scripts stay off: the only ones in the tree are husky's `prepare`
# (git hooks), esbuild's binary check and @parcel/watcher's source build,
# which bun blocks anyway. The build is byte-identical without them (#1526).
bun install --frozen-lockfile --ignore-scripts
# `build` makes the tokens and packages; the browser bundles are separate scripts.
bun run build
bun run build:js:dev
bun run build:js:prod
