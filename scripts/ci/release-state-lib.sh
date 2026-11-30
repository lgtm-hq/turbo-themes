#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Shared helpers that read the trusted release state of the remote —
# the current tip of main, its VERSION file, release tags and the open
# version PR — for the version-PR scripts (#1227). Source this file; do not
# run it.
#
# Everything here reads from the remote at call time. Nothing reads the
# checkout's own view of main, because that view is exactly what goes stale
# while the version PR is being generated. Every read fails closed: a remote
# or API that cannot be read ends the calling script, it never reads as
# "nothing there".
#
# Env vars:
#   RELEASE_REMOTE     Remote to read from (default: origin)
#   RELEASE_BOT_LOGIN  Author login of version PRs as gh reports it
#                      (default: app/lgtm-release-bot)
#   GITHUB_REPOSITORY  owner/repo for gh
#   GH_TOKEN           Optional. When set, git requests to https://github.com/
#                      authenticate with it through environment config, so the
#                      token never appears in argv or in the remote URL. The
#                      workflow checks out with persist-credentials disabled.

RELEASE_REMOTE="${RELEASE_REMOTE:-origin}"
RELEASE_BOT_LOGIN="${RELEASE_BOT_LOGIN:-app/lgtm-release-bot}"
RELEASE_VERSION_PATTERN='^[0-9]+\.[0-9]+\.[0-9]+$'

# Run git with a GitHub auth header when GH_TOKEN is available.
release_git() {
  if [[ -n "${GH_TOKEN:-}" ]]; then
    local basic
    basic=$(printf 'x-access-token:%s' "${GH_TOKEN}" | base64 | tr -d '\n')
    GIT_CONFIG_COUNT=1 \
      GIT_CONFIG_KEY_0="http.https://github.com/.extraheader" \
      GIT_CONFIG_VALUE_0="AUTHORIZATION: basic ${basic}" \
      git "$@"
  else
    git "$@"
  fi
}

# Fail unless <version> is a plain X.Y.Z release version.
release_require_version() {
  local label="$1" version="$2"
  if [[ ! "${version}" =~ ${RELEASE_VERSION_PATTERN} ]]; then
    echo "❌ ${label} '${version}' is not a valid X.Y.Z version" >&2
    exit 1
  fi
}

# Fetch the remote main into refs/remotes/<remote>/main and print its SHA.
# Tags are not fetched: local tags are never rewritten by this check.
release_fetch_main() {
  # Explicit returns: errexit does not apply inside command substitution.
  release_git fetch --quiet --no-tags "${RELEASE_REMOTE}" \
    "+refs/heads/main:refs/remotes/${RELEASE_REMOTE}/main" >&2 || return 1
  git rev-parse "refs/remotes/${RELEASE_REMOTE}/main"
}

# Succeed when <ref> exists on the remote, fail (1) when it does not. Any
# other ls-remote failure (unreachable remote, auth) ends the script: an
# unreadable remote must never read as "not there yet".
release_remote_ref_exists() {
  local ref="$1" status=0
  release_git ls-remote --exit-code "${RELEASE_REMOTE}" "${ref}" >/dev/null || status=$?
  case "${status}" in
  0) return 0 ;;
  2) return 1 ;;
  *)
    echo "❌ Could not read ${ref} from ${RELEASE_REMOTE} (git ls-remote exit ${status})" >&2
    exit 1
    ;;
  esac
}

# Fetch an existing remote branch into refs/remotes/<remote>/<branch> and
# print its SHA. Check existence first with release_remote_ref_exists.
release_fetch_branch() {
  local branch="$1"
  release_git fetch --quiet --no-tags "${RELEASE_REMOTE}" \
    "+refs/heads/${branch}:refs/remotes/${RELEASE_REMOTE}/${branch}" >&2 || return 1
  git rev-parse "refs/remotes/${RELEASE_REMOTE}/${branch}"
}

# Succeed when tag v<version> exists on the remote right now.
release_remote_tag_exists() {
  local version="$1"
  release_remote_ref_exists "refs/tags/v${version}"
}

# Print the VERSION file of the fetched remote main. Fails (non-zero, message
# on stderr) when main has no VERSION file, when it cannot be read, or when
# its content is not an X.Y.Z version. Call as `v=$(release_main_version) ||
# exit 1`: errexit does not reach into command substitution or `if`.
release_main_version() {
  local ref="refs/remotes/${RELEASE_REMOTE}/main" listing content
  if ! listing=$(git ls-tree "${ref}" -- VERSION); then
    echo "❌ Could not read the tree of ${ref}" >&2
    return 1
  fi
  if [[ -z "${listing}" ]]; then
    echo "❌ ${ref} has no VERSION file; cannot tell what has shipped" >&2
    return 1
  fi
  if ! content=$(git cat-file blob "${ref}:VERSION"); then
    echo "❌ Could not read VERSION from ${ref}" >&2
    return 1
  fi
  content=$(printf '%s' "${content}" | tr -d '[:space:]')
  if [[ ! "${content}" =~ ${RELEASE_VERSION_PATTERN} ]]; then
    echo "❌ VERSION on ${ref} is empty or malformed: '${content}'" >&2
    return 1
  fi
  printf '%s\n' "${content}"
}

# Succeed when <version> is at or below <shipped> in version order.
release_version_not_newer() {
  local version="$1" shipped="$2"
  [[ "$(printf '%s\n%s\n' "${version}" "${shipped}" | sort -V | tail -n 1)" == "${shipped}" ]]
}

# Succeed when <version> has already shipped: tagged on the remote, or main's
# VERSION already at or past it (the release merged but the tag is not out
# yet, which is the #1226 window). Sets RELEASE_SHIPPED_REASON. Needs a
# fetched main (release_fetch_main). Exits on any read failure.
release_version_shipped() {
  local version="$1" main_version
  if release_remote_tag_exists "${version}"; then
    RELEASE_SHIPPED_REASON="tag v${version} already exists"
    return 0
  fi
  main_version=$(release_main_version) || exit 1
  if release_version_not_newer "${version}" "${main_version}"; then
    RELEASE_SHIPPED_REASON="main already carries VERSION ${main_version}"
    return 0
  fi
  return 1
}

# Print "<number> <headRefOid>" for the open version PR from <branch> into
# main in this repository, or nothing when there is none. The list is
# filtered on base, head and repository rather than trusting the first
# result; more than one match is an error.
release_open_version_pr() {
  local branch="$1" json matches count
  json=$(gh pr list \
    --repo "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}" \
    --base main \
    --head "${branch}" \
    --state open \
    --json number,headRefOid,headRefName,baseRefName,isCrossRepository) || {
    echo "❌ Could not list open PRs for ${branch}" >&2
    exit 1
  }
  matches=$(jq -r --arg branch "${branch}" '
    if type != "array" then error("unexpected gh pr list output") else . end
    | map(select(.baseRefName == "main" and .headRefName == $branch and (.isCrossRepository | not)))
    | .[] | "\(.number) \(.headRefOid)"' <<<"${json}") || {
    echo "❌ Could not parse open PRs for ${branch}" >&2
    exit 1
  }
  count=$(grep -c . <<<"${matches}" || true)
  if [[ "${count}" -gt 1 ]]; then
    echo "❌ ${count} open PRs from ${branch} into main; expected at most one" >&2
    exit 1
  fi
  if [[ -n "${matches}" ]]; then
    printf '%s\n' "${matches}"
  fi
  return 0
}

# Read PR <number> into RELEASE_PR_JSON. Exits when it cannot be read.
release_read_pr() {
  RELEASE_PR_JSON=$(gh pr view "$1" \
    --repo "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}" \
    --json number,state,author,headRefName,baseRefName,isCrossRepository,autoMergeRequest) || {
    echo "❌ Could not read PR #$1" >&2
    exit 1
  }
}

# Succeed when the PR in RELEASE_PR_JSON is this workflow's own open version
# PR for <branch>: authored by the release bot, from <branch>, into main, in
# this repository. Sets RELEASE_PR_MISMATCH to the reason otherwise.
release_pr_is_own() {
  local branch="$1"
  RELEASE_PR_MISMATCH=$(jq -r --arg branch "${branch}" --arg bot "${RELEASE_BOT_LOGIN}" '
    [
      (if .state != "OPEN" then "state is \(.state)" else empty end),
      (if .author.login != $bot then "author is \(.author.login), not \($bot)" else empty end),
      (if .headRefName != $branch then "head is \(.headRefName), not \($branch)" else empty end),
      (if .baseRefName != "main" then "base is \(.baseRefName), not main" else empty end),
      (if .isCrossRepository then "head is in another repository" else empty end)
    ] | join("; ")' <<<"${RELEASE_PR_JSON}") || {
    echo "❌ Could not parse PR details" >&2
    exit 1
  }
  [[ -z "${RELEASE_PR_MISMATCH}" ]]
}

# Succeed when the PR in RELEASE_PR_JSON has auto-merge enabled.
release_pr_auto_merge_enabled() {
  [[ "$(jq -r '.autoMergeRequest != null' <<<"${RELEASE_PR_JSON}")" == "true" ]]
}

# Append key=value to $GITHUB_OUTPUT (or stdout outside Actions).
release_output() {
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf '%s=%s\n' "$1" "$2" >>"${GITHUB_OUTPUT}"
  fi
  printf '  %s=%s\n' "$1" "$2"
}
