#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Check the version PR that was just published against the base it
# was revalidated on (#1227).
#
# revalidate-version-pr.sh runs right before publication, but
# peter-evans/create-pull-request re-fetches main itself and replays the bump
# onto whatever main is at that moment. If main moves in the seconds between
# the two, the pushed commit sits on a base its artifacts were not computed
# against. This script closes that gap:
#
#   head built on the validated base        -> ok
#   main moved and the version has shipped  -> close the PR as a duplicate
#                                              (closed=true). The run for the
#                                              release commit is skipped by
#                                              guard-release-commit.sh, so
#                                              nothing else would clean it up.
#   main moved by an ordinary change        -> stale=true. The PR stays open;
#                                              the run for the new main
#                                              revalidates and refreshes it.
#                                              Auto-merge is left to that run.
#
# Env vars:
#   PR_NUMBER          Required. The published PR
#   NEXT_VERSION       Required
#   EXPECTED_BASE_SHA  Required. Base that revalidate-version-pr.sh approved
#   RELEASE_BRANCH     Default: release/version-$NEXT_VERSION
#   GITHUB_REPOSITORY  owner/repo for gh
#   GH_TOKEN           Token for gh and git reads
#
# Outputs (GITHUB_OUTPUT): closed, stale, detail

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ci/release-state-lib.sh
source "${SCRIPT_DIR}/release-state-lib.sh"

PR_NUMBER="${PR_NUMBER:?PR_NUMBER is required}"
NEXT_VERSION="${NEXT_VERSION:?NEXT_VERSION is required}"
EXPECTED_BASE_SHA="${EXPECTED_BASE_SHA:?EXPECTED_BASE_SHA is required}"
RELEASE_BRANCH="${RELEASE_BRANCH:-release/version-${NEXT_VERSION}}"

finish() {
  release_output closed "$1"
  release_output stale "$2"
  release_output detail "$3"
  exit 0
}

if ! release_remote_ref_exists "refs/heads/${RELEASE_BRANCH}"; then
  echo "❌ Release branch '${RELEASE_BRANCH}' not found on ${RELEASE_REMOTE} after publication" >&2
  exit 1
fi
HEAD_SHA=$(release_fetch_branch "${RELEASE_BRANCH}")
PARENT=$(git rev-parse --verify "${HEAD_SHA}^1")

if [[ "${PARENT}" == "${EXPECTED_BASE_SHA}" ]]; then
  echo "✅ PR #${PR_NUMBER} is built on the validated base ${EXPECTED_BASE_SHA}"
  finish false false "PR #${PR_NUMBER} is built on ${EXPECTED_BASE_SHA}."
fi

MAIN_SHA=$(release_fetch_main)
echo "main is now ${MAIN_SHA}"
if release_version_shipped "${NEXT_VERSION}"; then
  detail="main moved while PR #${PR_NUMBER} was being published and v${NEXT_VERSION} has shipped (${RELEASE_SHIPPED_REASON}). Closed as a duplicate."
  echo "::warning title=Duplicate version PR closed::${detail}"
  gh pr close "${PR_NUMBER}" \
    --repo "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}" \
    --comment "Closing automatically: v${NEXT_VERSION} shipped while this PR was being published (${RELEASE_SHIPPED_REASON}), so this bump is a duplicate (#1227). The next change on main opens a fresh version PR."
  finish true false "${detail}"
fi

detail="main moved while PR #${PR_NUMBER} was being published (built on ${PARENT}, validated on ${EXPECTED_BASE_SHA}). Left open without auto-merge; the run for the new main refreshes it."
echo "::warning title=Version PR published on a moved main::${detail}"
finish false true "${detail}"
