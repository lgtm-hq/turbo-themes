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
#   already-tagged      tag v<NEXT_VERSION> exists          -> no-op
#   already-released    main's VERSION is at/past it        -> no-op
#   stale-base          main moved since the base           -> no-op; the push
#                       that moved main has its own run (serialised by the
#                       workflow concurrency group), which recomputes
#   stale-candidate     the branch about to be pushed is not built directly
#                       on the base                          -> no-op
#   equivalent-pr-open  an open PR for the release branch already has this
#                       exact tree on this exact base       -> no-op
#   update-existing-pr  an open PR for the version exists on an older base or
#                       with other content                  -> publish
#   ready               nothing published yet               -> publish
#
# A no-op is a clean exit 0 with publish=false. Any error reading the remote
# or the GitHub API exits non-zero, so the workflow never publishes on an
# unverified state.
#
# Env vars:
#   NEXT_VERSION       Required. Computed version, e.g. 1.2.3
#   RELEASE_BRANCH     Release branch (default: release/version-$NEXT_VERSION)
#   EXPECTED_BASE_SHA  Commit the version was computed on (default: HEAD)
#   CANDIDATE_REF      Optional local ref holding the commit to be pushed. When
#                      unset, the candidate is the working tree (tracked and
#                      untracked, non-ignored files), as create-pull-request
#                      will commit it.
#   GITHUB_REPOSITORY  owner/repo for gh
#   GH_TOKEN           Token for gh and for git reads (see release-state-lib.sh)
#
# Outputs (GITHUB_OUTPUT): publish, reason, detail, base_sha, main_sha and,
# when one exists, existing_pr.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ci/release-state-lib.sh
source "${SCRIPT_DIR}/release-state-lib.sh"

NEXT_VERSION="${NEXT_VERSION:?NEXT_VERSION is required}"
RELEASE_BRANCH="${RELEASE_BRANCH:-release/version-${NEXT_VERSION}}"

if [[ "${RELEASE_BRANCH}" != "release/version-${NEXT_VERSION}" ]]; then
  echo "❌ RELEASE_BRANCH '${RELEASE_BRANCH}' does not match v${NEXT_VERSION}" >&2
  exit 1
fi

cd "$(git rev-parse --show-toplevel)"

BASE_SHA=$(git rev-parse --verify "${EXPECTED_BASE_SHA:-HEAD}^{commit}")

finish() {
  local publish="$1" reason="$2" detail="$3"
  if [[ "${publish}" == "true" ]]; then
    echo "✅ ${detail}"
  else
    echo "::notice title=Version PR not published (${reason})::${detail}"
  fi
  release_output publish "${publish}"
  release_output reason "${reason}"
  release_output detail "${detail}"
  exit 0
}

# Tree that would be published, as a tree object id.
candidate_tree() {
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

if release_remote_tag_exists "${NEXT_VERSION}"; then
  finish false already-tagged "v${NEXT_VERSION} is already tagged, so it has shipped. Nothing to publish."
fi

MAIN_VERSION=$(release_main_version)
if release_version_not_newer "${NEXT_VERSION}" "${MAIN_VERSION}"; then
  finish false already-released "main already carries VERSION ${MAIN_VERSION}, so v${NEXT_VERSION} has been released (its tag may still be on the way). Nothing to publish."
fi

if [[ "${MAIN_SHA}" != "${BASE_SHA}" ]]; then
  finish false stale-base "main moved from ${BASE_SHA} to ${MAIN_SHA} while v${NEXT_VERSION} was being computed. The artifacts are stale and were not pushed; the run for ${MAIN_SHA} recomputes the version."
fi

if [[ -n "${CANDIDATE_REF:-}" ]]; then
  CANDIDATE_PARENT=$(git rev-parse --verify "${CANDIDATE_REF}^1")
  if [[ "${CANDIDATE_PARENT}" != "${BASE_SHA}" ]]; then
    finish false stale-candidate "${CANDIDATE_REF} is built on ${CANDIDATE_PARENT}, not on the validated base ${BASE_SHA}. It was not pushed."
  fi
fi

TREE=$(candidate_tree)

EXISTING=$(gh pr list \
  --repo "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}" \
  --head "${RELEASE_BRANCH}" \
  --state open \
  --json number,headRefOid \
  --jq '.[0] | select(. != null) | "\(.number) \(.headRefOid)"')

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
    finish false equivalent-pr-open "PR #${PR_NUMBER} already carries this exact v${NEXT_VERSION} bump on ${BASE_SHA}. Nothing to publish."
  fi
fi

finish true update-existing-pr "PR #${PR_NUMBER} for v${NEXT_VERSION} is open but not built from ${BASE_SHA} with this content. Updating it."
