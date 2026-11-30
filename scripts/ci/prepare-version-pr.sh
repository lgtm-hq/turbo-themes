#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Compute the next version, regenerate version-stamped artifacts and
# revalidate them against the remote, as one unit, recomputing on the current
# main when main moves underneath (#1227).
#
# Stopping on a moved main and relying on a later run is not safe: the
# workflow's concurrency group keeps only one pending run, so a re-run of an
# old run can displace the pending run for the latest main, and a release
# commit's own run is skipped by guard-release-commit.sh. So when
# revalidation reports stale-base, this script moves the checkout to the
# current main and runs the whole unit again. Artifacts are only ever handed
# to the publisher together with a revalidation of the same base.
#
#   ready / update-existing-pr     -> publish=true
#   already-tagged / already-released / equivalent-pr-open
#                                  -> publish=false (benign)
#   no bump needed on current main -> bump_needed=false
#   main tip is a release commit whose tag is absent (auto-tag will tag
#   this commit) or already on this commit
#                                  -> publish=false, reason released-at-tip.
#                                     Every change before it ships in that
#                                     release. If the tag exists on another
#                                     commit (a late duplicate release commit,
#                                     #1226), nothing tags this one, so the
#                                     version is recomputed from here.
#   main still moving after MAX_ATTEMPTS
#                                  -> exit 1 (red), reason main-unstable
#
# Env vars:
#   MAX_ATTEMPTS    Units to run before giving up (default: 3)
#   COMPUTE_CMD     Default: node scripts/ci/compute-next-version.mjs
#   REGENERATE_CMD  Default: ./scripts/ci/regenerate-release-artifacts.sh
#   INSTALL_CMD     Run after moving to a main with a different bun.lock or
#                   package.json (default: bun install --frozen-lockfile)
#   plus everything revalidate-version-pr.sh and release-state-lib.sh read.
#
# This step runs build code (compute, regenerate, install and dependency
# lifecycle scripts), so it runs with no token anywhere in its environment:
# it refuses to start if one is set. Its remote reads are anonymous git
# (public repository). The open-PR check, which needs the API, runs in a
# separate token-bearing step that runs no build code.
#
# Outputs (GITHUB_OUTPUT): compute-next-version.mjs outputs for the final
# attempt, revalidate-version-pr.sh outputs, attempts.

set -euo pipefail

for token_var in RELEASE_GH_TOKEN GH_TOKEN GITHUB_TOKEN; do
  if [[ -n "${!token_var:-}" ]]; then
    echo "❌ ${token_var} is set. This step runs build code and must run without any token." >&2
    exit 1
  fi
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ci/release-state-lib.sh
source "${SCRIPT_DIR}/release-state-lib.sh"

MAX_ATTEMPTS="${MAX_ATTEMPTS:-3}"
COMPUTE_CMD="${COMPUTE_CMD:-node scripts/ci/compute-next-version.mjs}"
REGENERATE_CMD="${REGENERATE_CMD:-./scripts/ci/regenerate-release-artifacts.sh}"
INSTALL_CMD="${INSTALL_CMD:-bun install --frozen-lockfile}"
FINAL_OUTPUT="${GITHUB_OUTPUT:-}"

if [[ ! "${MAX_ATTEMPTS}" =~ ^[1-9][0-9]*$ ]]; then
  echo "❌ MAX_ATTEMPTS must be a positive integer" >&2
  exit 1
fi

cd "$(git rev-parse --show-toplevel)"

WORK=$(mktemp -d)
trap 'rm -rf "${WORK}"' EXIT

# Value of <key> in an outputs file (last write wins), empty when absent.
read_output() {
  local file="$1" key="$2"
  { grep -E "^${key}=" "${file}" || true; } | tail -n 1 | cut -d= -f2-
}

# Hand the final attempt's outputs to the workflow.
emit() {
  if [[ -n "${FINAL_OUTPUT}" ]]; then
    cat "$@" >>"${FINAL_OUTPUT}"
  fi
  GITHUB_OUTPUT="${FINAL_OUTPUT}" release_output attempts "${attempt}"
}

attempt=1
while :; do
  BASE_SHA=$(git rev-parse HEAD)
  compute_out="${WORK}/compute-${attempt}"
  revalidate_out="${WORK}/revalidate-${attempt}"
  : >"${compute_out}"
  : >"${revalidate_out}"
  echo "::group::Attempt ${attempt}/${MAX_ATTEMPTS} on ${BASE_SHA}"

  GITHUB_OUTPUT="${compute_out}" bash -c "${COMPUTE_CMD}"

  if [[ "$(read_output "${compute_out}" bump_needed)" == "true" ]]; then
    bash -c "${REGENERATE_CMD}"
    GITHUB_OUTPUT="${revalidate_out}" \
      EXPECTED_BASE_SHA="${BASE_SHA}" \
      NEXT_VERSION="$(read_output "${compute_out}" next_version)" \
      RELEASE_BRANCH="release/version-$(read_output "${compute_out}" next_version)" \
      CANDIDATE_REF="" \
      PR_LOOKUP=false \
      "${SCRIPT_DIR}/revalidate-version-pr.sh"
    reason=$(read_output "${revalidate_out}" reason)
    MAIN_SHA=$(read_output "${revalidate_out}" main_sha)
  else
    # No bump on this base. That only counts if this base is still main.
    MAIN_SHA=$(release_fetch_main)
    reason=no-bump
    [[ "${MAIN_SHA}" == "${BASE_SHA}" ]] || reason=stale-base
  fi
  echo "::endgroup::"

  if [[ "${reason}" != "stale-base" ]]; then
    emit "${compute_out}" "${revalidate_out}"
    exit 0
  fi

  if [[ "${attempt}" -ge "${MAX_ATTEMPTS}" ]]; then
    detail="main moved during each of ${MAX_ATTEMPTS} attempts (last seen ${MAIN_SHA}). Nothing was published. Re-run the workflow once main is quiet."
    echo "::error title=Version PR not published (main-unstable)::${detail}"
    printf 'publish=false\nreason=main-unstable\nbenign_noop=false\ndetail=%s\n' "${detail}" >"${revalidate_out}"
    emit "${compute_out}" "${revalidate_out}"
    exit 1
  fi

  echo "🔁 main moved from ${BASE_SHA} to ${MAIN_SHA}; recomputing on the current main."
  deps_changed=false
  if ! git diff --quiet "${BASE_SHA}" "${MAIN_SHA}" -- bun.lock package.json ':(glob)**/package.json'; then
    deps_changed=true
  fi
  git reset --quiet --hard "${MAIN_SHA}"
  # Remove untracked and ignored output of the old base (dist, generated
  # theme CSS, caches) so nothing built on it survives into this attempt.
  # Installed dependencies are kept only while the lockfile and manifests are
  # unchanged; otherwise they go too and are reinstalled below.
  if [[ "${deps_changed}" == "true" ]]; then
    git clean --quiet -ffdx
  else
    git clean --quiet -ffdx -e node_modules
  fi
  # New tags only; an existing local tag is never overwritten (no '+').
  release_git fetch --quiet "${RELEASE_REMOTE}" 'refs/tags/*:refs/tags/*' >&2

  if [[ "$(git log -1 --format=%s "${MAIN_SHA}")" =~ ^chore\(release\): ]]; then
    released=$(release_main_version) || exit 1
    tag_commit=$(release_remote_tag_commit "${released}") || exit 1
    if [[ -z "${tag_commit}" ]]; then
      # "Not tagged yet" only means "this commit will be tagged" if the tip
      # is the commit that introduced v<released>. If its parent already
      # carries that VERSION, an earlier untagged release commit exists and
      # auto-tag may tag that one instead, leaving changes in between
      # outside the release. Do not end green on that assumption.
      parent_version=$({ git cat-file blob "${MAIN_SHA}^1:VERSION" 2>/dev/null || true; } | tr -d '[:space:]')
      if [[ "${parent_version}" == "${released}" ]]; then
        earlier=$(git log -1 --format=%H "${MAIN_SHA}^1" -- VERSION)
        detail="main is now the release commit ${MAIN_SHA} for v${released}, but ${earlier} already set VERSION ${released} and v${released} is not tagged, so it is ambiguous which commit will be tagged and whether ${BASE_SHA} ships in it. Nothing was published. Re-run this failed run once v${released} is tagged; a new manual run from this release commit is skipped by the release guard."
        echo "::error title=Version PR not published (release-ambiguous)::${detail}"
        printf 'publish=false\nreason=release-ambiguous\nbenign_noop=false\ndetail=%s\n' "${detail}" >"${revalidate_out}"
        emit "${compute_out}" "${revalidate_out}"
        exit 1
      fi
    fi
    if [[ -z "${tag_commit}" || "${tag_commit}" == "${MAIN_SHA}" ]]; then
      if [[ -z "${tag_commit}" ]]; then
        detail="main is now the release commit ${MAIN_SHA} for v${released}, which is not tagged yet; auto-tag tags this commit, so every change before it, including ${BASE_SHA}, ships in v${released}. Nothing to publish."
      else
        detail="main is now the release commit ${MAIN_SHA}, already tagged v${released}; every change before it, including ${BASE_SHA}, shipped in v${released}. Nothing to publish."
      fi
      echo "::notice title=Version PR not published (released-at-tip)::${detail}"
      printf 'bump_needed=true\nnext_version=%s\n' "${released}" >"${compute_out}"
      printf 'publish=false\nreason=released-at-tip\nbenign_noop=true\ndetail=%s\nbase_sha=%s\nmain_sha=%s\n' \
        "${detail}" "${MAIN_SHA}" "${MAIN_SHA}" >"${revalidate_out}"
      emit "${compute_out}" "${revalidate_out}"
      exit 0
    fi
    # The tag exists elsewhere (#1226 pattern: a late duplicate release
    # commit). Auto-tag skips it, so changes before it are not in any tag
    # yet. Recompute from here with the freshly fetched tags.
    echo "ℹ️ ${MAIN_SHA} is a release commit for v${released}, but that tag is on ${tag_commit}; recomputing."
  fi

  if [[ "${deps_changed}" == "true" ]]; then
    bash -c "${INSTALL_CMD}"
  fi
  attempt=$((attempt + 1))
done
