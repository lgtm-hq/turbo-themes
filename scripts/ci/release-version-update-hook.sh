#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: version-update-script of lgtm-ci's reusable-release-version-pr.yml
# (#1526). Writes the version the reusable computed into every version file
# and the changelog, then rebuilds the committed artifacts that embed it.
#
# Runs in the reusable's version-update-hook job: no secrets, no token,
# Bun and Node installed by the reusable, registry.npmjs.org as the only
# extra host. The reusable checks out the default-branch tip it computed on,
# runs this from the repository root and turns what it changed into the
# version PR's diff. Every path it may change is listed once, in
# hook-allowed-paths of .github/workflows/release-version-pr.yml; the
# reusable refuses any other path, and test/release-version-update-hook.test.ts
# proves this script writes exactly that list.
#
# Environment variables (set by the reusable):
#   NEXT_VERSION          - The version to write (X.Y.Z)
#   RELEASE_METADATA_PATH - Read-only release metadata (unused)
#
# Usage: NEXT_VERSION=1.2.3 ./scripts/ci/release-version-update-hook.sh

set -euo pipefail

: "${NEXT_VERSION:?NEXT_VERSION is required}"

# The reusable already strips these; refuse rather than build with one.
for token_var in GH_TOKEN GITHUB_TOKEN; do
  if [[ -n "${!token_var:-}" ]]; then
    echo "::error title=release-version-update-hook::${token_var} is set; this hook runs build code and must run without a token" >&2
    exit 1
  fi
done

cd "$(git rev-parse --show-toplevel)"

# Lifecycle scripts stay off: the only ones in the tree are husky's `prepare`
# (git hooks), esbuild's binary check and @parcel/watcher's source build,
# which bun blocks anyway. The build is byte-identical without them (#1526).
bun install --frozen-lockfile --ignore-scripts
node scripts/ci/apply-release-version.mjs
./scripts/ci/regenerate-release-artifacts.sh
