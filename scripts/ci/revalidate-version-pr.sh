#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Revalidate a computed version bump against the current remote main
# and tags immediately before the release branch is pushed (#1227).
#
# The version and every generated artifact are computed against the checkout
# (the base). Generation takes tens of seconds; in #1211 and #1226 another
# version PR merged in that window and this workflow then opened a duplicate
# PR for a version that had already shipped. This script re-reads the remote
# and allows publication only when the computation is still current:
#
#   stale-base          main moved since the base           -> no-op here;
#                       prepare-version-pr.sh recomputes on the new main.
#                       Checked first: the outcomes below only hold for the
#                       main the version was computed on.
#   already-tagged      tag v<NEXT_VERSION> exists          -> no-op
#   already-released    main's VERSION is at/past it        -> no-op
#   stale-candidate     the branch about to be pushed is not built directly
#                       on the base                          -> no-op
#   equivalent-pr-open  the open version PR into main already has this exact
#                       tree on this exact base             -> no-op; its
#                       number is output as equivalent_pr so the workflow
#                       still requests review and enables auto-merge on it
#   update-existing-pr  the open version PR is on an older base or has other
#                       content                             -> publish
#   ready               nothing published yet               -> publish
#
# A no-op is exit 0 with publish=false. benign_noop=true only for the three
# outcomes that positively establish there is nothing to publish
# (already-tagged, already-released, equivalent-pr-open). Any error reading
# the remote or the GitHub API exits non-zero with no publish output, so the
# workflow never publishes, and never reports a benign no-op, on an
# unverified state.
#
# Env vars:
#   NEXT_VERSION       Required. Computed version, X.Y.Z
#   RELEASE_BRANCH     Release branch (default: release/version-$NEXT_VERSION)
#   EXPECTED_BASE_SHA  Commit the version was computed on (default: HEAD)
#   CANDIDATE_REF      Optional local ref holding the commit to be pushed. When
#                      unset, the candidate is the working tree (tracked and
#                      untracked, non-ignored files), as create-pull-request
#                      will commit it.
#   CANDIDATE_TREE     Optional tree id to compare instead (the candidate_tree
#                      output of an earlier run on the same checkout).
#   PR_LOOKUP          'false' to stop after the git checks, before any gh
#                      call: the token-free step that runs build code uses it
#                      and outputs candidate_tree for the open-PR check that
#                      follows in a token-bearing step. Default: true.
#   FAIL_ON_STALE      'true' to exit 1 (after writing outputs) on stale-base
#                      or stale-candidate, for steps that must not rebuild.
#   GITHUB_REPOSITORY  owner/repo for gh
#   RELEASE_GH_TOKEN   Token for gh and git reads (see release-state-lib.sh)
#
# Outputs (GITHUB_OUTPUT): publish, reason, detail, benign_noop, base_sha,
# main_sha, candidate_tree and, when they apply, existing_pr and
# equivalent_pr.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ci/release-state-lib.sh
source "${SCRIPT_DIR}/release-state-lib.sh"

NEXT_VERSION="${NEXT_VERSION:?NEXT_VERSION is required}"
release_require_version NEXT_VERSION "${NEXT_VERSION}"
RELEASE_BRANCH="${RELEASE_BRANCH:-release/version-${NEXT_VERSION}}"

if [[ "${RELEASE_BRANCH}" != "release/version-${NEXT_VERSION}" ]]; then
  echo "❌ RELEASE_BRANCH '${RELEASE_BRANCH}' does not match v${NEXT_VERSION}" >&2
  exit 1
fi

cd "$(git rev-parse --show-toplevel)"

BASE_SHA=$(git rev-parse --verify "${EXPECTED_BASE_SHA:-HEAD}^{commit}")

finish() {
  local publish="$1" reason="$2" detail="$3" benign=false
  case "${reason}" in
  already-tagged | already-released | equivalent-pr-open) benign=true ;;
  esac
  if [[ "${publish}" == "true" ]]; then
    echo "✅ ${detail}"
  else
    echo "::notice title=Version PR not published (${reason})::${detail}"
  fi
  release_output publish "${publish}"
  release_output reason "${reason}"
  release_output detail "${detail}"
  release_output benign_noop "${benign}"
  if [[ "${FAIL_ON_STALE:-}" == "true" && "${reason}" == stale-* ]]; then
    echo "::error title=Version PR not published (${reason})::${detail}"
    exit 1
  fi
  exit 0
}

# Tree that would be published, as a tree object id.
candidate_tree() {
  if [[ -n "${CANDIDATE_TREE:-}" ]]; then
    [[ "$(git cat-file -t "${CANDIDATE_TREE}")" == "tree" ]] || return 1
    echo "${CANDIDATE_TREE}"
    return
  fi
  if [[ -n "${CANDIDATE_REF:-}" ]]; then
    git rev-parse --verify "${CANDIDATE_REF}^{tree}"
    return
  fi
  # A fresh index (no stat cache) makes git hash every file. Copying the real
  # index would carry stat data that can hide a same-size edit made within
  # the index's mtime second (racy git), e.g. VERSION 1.2.3 -> 1.2.4.
  # Explicit returns: errexit does not apply inside command substitution.
  local tmp_dir tree status=0
  tmp_dir=$(mktemp -d) || return 1
  {
    GIT_INDEX_FILE="${tmp_dir}/index" git read-tree "${BASE_SHA}" &&
      GIT_INDEX_FILE="${tmp_dir}/index" git add -A &&
      tree=$(GIT_INDEX_FILE="${tmp_dir}/index" git write-tree)
  } || status=$?
  rm -rf "${tmp_dir}"
  [[ ${status} -eq 0 ]] || return "${status}"
  echo "${tree}"
}

echo "🔍 Revalidating v${NEXT_VERSION} (computed on ${BASE_SHA}) against ${RELEASE_REMOTE}/main and tags..."

MAIN_SHA=$(release_fetch_main)
release_output base_sha "${BASE_SHA}"
release_output main_sha "${MAIN_SHA}"

# A moved main is checked first: every other outcome, including the no-ops,
# only holds for the main the version was computed on. Accepting "already
# tagged" for an old base would end a re-run green while changes that landed
# after that release are never computed.
if [[ "${MAIN_SHA}" != "${BASE_SHA}" ]]; then
  finish false stale-base "main moved from ${BASE_SHA} to ${MAIN_SHA} while v${NEXT_VERSION} was being computed. The artifacts are stale and were not pushed."
fi

if release_remote_tag_exists "${NEXT_VERSION}"; then
  finish false already-tagged "v${NEXT_VERSION} is already tagged, so it has shipped. Nothing to publish."
fi

MAIN_VERSION=$(release_main_version) || exit 1
if release_version_not_newer "${NEXT_VERSION}" "${MAIN_VERSION}"; then
  finish false already-released "main (${MAIN_SHA}) already carries VERSION ${MAIN_VERSION}, so v${NEXT_VERSION} has been released (its tag may still be on the way). Nothing to publish."
fi

if [[ -n "${CANDIDATE_REF:-}" ]]; then
  CANDIDATE_PARENT=$(git rev-parse --verify "${CANDIDATE_REF}^1")
  if [[ "${CANDIDATE_PARENT}" != "${BASE_SHA}" ]]; then
    finish false stale-candidate "${CANDIDATE_REF} is built on ${CANDIDATE_PARENT}, not on the validated base ${BASE_SHA}. It was not pushed."
  fi
fi

TREE=$(candidate_tree)
release_output candidate_tree "${TREE}"

if [[ "${PR_LOOKUP:-true}" == "false" ]]; then
  finish true ready "main is still ${BASE_SHA} and v${NEXT_VERSION} is not tagged or on main. The open-PR check follows."
fi

EXISTING=$(release_open_version_pr "${RELEASE_BRANCH}") || exit 1

if [[ -z "${EXISTING}" ]]; then
  finish true ready "main is still ${BASE_SHA} and v${NEXT_VERSION} is neither tagged nor open. Publishing."
fi

read -r PR_NUMBER PR_HEAD <<<"${EXISTING}"
release_output existing_pr "${PR_NUMBER}"

REMOTE_HEAD=""
if release_remote_ref_exists "refs/heads/${RELEASE_BRANCH}"; then
  REMOTE_HEAD=$(release_fetch_branch "${RELEASE_BRANCH}")
fi
if [[ -n "${REMOTE_HEAD}" && "${REMOTE_HEAD}" == "${PR_HEAD}" ]]; then
  PR_PARENT=$(git rev-parse --verify "${PR_HEAD}^1")
  PR_TREE=$(git rev-parse --verify "${PR_HEAD}^{tree}")
  if [[ "${PR_PARENT}" == "${BASE_SHA}" && "${PR_TREE}" == "${TREE}" ]]; then
    release_output equivalent_pr "${PR_NUMBER}"
    finish false equivalent-pr-open "PR #${PR_NUMBER} already carries this exact v${NEXT_VERSION} bump on ${BASE_SHA}. Nothing to push; review and auto-merge are ensured on it."
  fi
fi

finish true update-existing-pr "PR #${PR_NUMBER} for v${NEXT_VERSION} is open but not built from ${BASE_SHA} with this content. Updating it."
