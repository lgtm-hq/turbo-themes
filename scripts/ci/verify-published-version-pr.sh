#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Check the version PR that was just published (or found already
# equivalent) against the current remote state before review is requested
# and auto-merge is enabled (#1227).
#
# Revalidation runs right before publication, but create-pull-request
# re-fetches main itself and replays the bump onto whatever main is at that
# moment, and releases or tags can land at any time. So this script always
# re-reads main and the tags, whatever the PR's parent is:
#
#   version has shipped            -> close the PR as a duplicate (closed=true).
#                                     The run for the release commit is skipped
#                                     by guard-release-commit.sh, so nothing else
#                                     would clean it up.
#   main moved, or the PR is not on the validated base
#                                  -> stale=true. Auto-merge is turned off if an
#                                     earlier run enabled it; the run for the
#                                     new main recomputes and re-enables it.
#   otherwise                      -> ready=true: request review, enable
#                                     auto-merge.
#
# Mutations (close, disable auto-merge) happen only on this workflow's own PR:
# authored by the release bot, from release/version-<NEXT_VERSION>, into main,
# in this repository. Any other PR is reported (own=false) and left alone.
#
# Env vars:
#   PR_NUMBER          Required. The published PR
#   NEXT_VERSION       Required. X.Y.Z
#   EXPECTED_BASE_SHA  Required. Base that revalidation approved
#   RELEASE_BRANCH     Default: release/version-$NEXT_VERSION
#   GITHUB_REPOSITORY  owner/repo for gh
#   RELEASE_GH_TOKEN   Token for gh and git reads (see release-state-lib.sh)
#
# Outputs (GITHUB_OUTPUT): own, closed, stale, ready, detail

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ci/release-state-lib.sh
source "${SCRIPT_DIR}/release-state-lib.sh"

PR_NUMBER="${PR_NUMBER:?PR_NUMBER is required}"
NEXT_VERSION="${NEXT_VERSION:?NEXT_VERSION is required}"
release_require_version NEXT_VERSION "${NEXT_VERSION}"
EXPECTED_BASE_SHA="${EXPECTED_BASE_SHA:?EXPECTED_BASE_SHA is required}"
RELEASE_BRANCH="${RELEASE_BRANCH:-release/version-${NEXT_VERSION}}"

finish() {
  release_output own "${OWN}"
  release_output closed "$1"
  release_output stale "$2"
  release_output ready "$3"
  release_output detail "$4"
  exit 0
}

if ! release_remote_ref_exists "refs/heads/${RELEASE_BRANCH}"; then
  echo "❌ Release branch '${RELEASE_BRANCH}' not found on ${RELEASE_REMOTE} after publication" >&2
  exit 1
fi
HEAD_SHA=$(release_fetch_branch "${RELEASE_BRANCH}")
PARENT=$(git rev-parse --verify "${HEAD_SHA}^1")
MAIN_SHA=$(release_fetch_main)
echo "PR #${PR_NUMBER}: head ${HEAD_SHA} on ${PARENT}; validated base ${EXPECTED_BASE_SHA}; main ${MAIN_SHA}"

release_read_pr "${PR_NUMBER}"
OWN=true
if ! release_pr_is_own "${RELEASE_BRANCH}"; then
  OWN=false
  echo "::warning title=Not this workflow's version PR::PR #${PR_NUMBER}: ${RELEASE_PR_MISMATCH}. It is reported only, never changed."
fi

if release_version_shipped "${NEXT_VERSION}"; then
  if [[ "${OWN}" != "true" ]]; then
    finish false true false "v${NEXT_VERSION} has shipped (${RELEASE_SHIPPED_REASON}), but PR #${PR_NUMBER} is not this workflow's own version PR (${RELEASE_PR_MISMATCH}), so it was left open. Close it by hand if it is a duplicate."
  fi
  detail="v${NEXT_VERSION} has shipped (${RELEASE_SHIPPED_REASON}), so PR #${PR_NUMBER} is a duplicate. Closed."
  echo "::warning title=Duplicate version PR closed::${detail}"
  release_gh pr close "${PR_NUMBER}" \
    --repo "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}" \
    --comment "Closing automatically: v${NEXT_VERSION} has shipped (${RELEASE_SHIPPED_REASON}), so this bump is a duplicate (#1227). The next change on main opens a fresh version PR."
  finish true false false "${detail}"
fi

if [[ "${PARENT}" != "${EXPECTED_BASE_SHA}" || "${MAIN_SHA}" != "${EXPECTED_BASE_SHA}" ]]; then
  detail="PR #${PR_NUMBER} is built on ${PARENT}; it was validated on ${EXPECTED_BASE_SHA} and main is now ${MAIN_SHA}. Its artifacts may not match main, so it must not merge as is; the run for the current main recomputes it."
  if [[ "${OWN}" == "true" ]] && release_pr_auto_merge_enabled; then
    release_gh pr merge "${PR_NUMBER}" \
      --repo "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}" \
      --disable-auto
    release_read_pr "${PR_NUMBER}"
    if release_pr_auto_merge_enabled; then
      echo "❌ Auto-merge is still enabled on stale PR #${PR_NUMBER}" >&2
      exit 1
    fi
    detail="${detail} Auto-merge was turned off."
  fi
  echo "::warning title=Version PR is stale::${detail}"
  finish false true false "${detail}"
fi

if [[ "${OWN}" != "true" ]]; then
  finish false false false "PR #${PR_NUMBER} is current but not this workflow's own version PR (${RELEASE_PR_MISMATCH}); no review request or auto-merge."
fi

echo "✅ PR #${PR_NUMBER} is built on ${EXPECTED_BASE_SHA}, which is still main, and v${NEXT_VERSION} has not shipped."
finish false false true "PR #${PR_NUMBER} is current."
