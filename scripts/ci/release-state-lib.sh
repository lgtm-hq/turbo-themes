#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Shared helpers that read the trusted release state of the remote —
# the current tip of main, its VERSION file and release tags — for the
# version-PR revalidation scripts (#1227). Source this file; do not run it.
#
# Everything here reads from the remote at call time. Nothing reads the
# checkout's own view of main, because that view is exactly what goes stale
# while the version PR is being generated.
#
# Env vars:
#   RELEASE_REMOTE   Remote to read from (default: origin)
#   GH_TOKEN         Optional. When set, git requests to https://github.com/
#                    authenticate with it through environment config, so the
#                    token never appears in argv or in the remote URL. The
#                    workflow checks out with persist-credentials disabled.

RELEASE_REMOTE="${RELEASE_REMOTE:-origin}"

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

# Print the VERSION file of the fetched remote main (empty when absent).
release_main_version() {
  git show "refs/remotes/${RELEASE_REMOTE}/main:VERSION" 2>/dev/null | tr -d '[:space:]' || true
}

# Succeed when <version> is at or below <shipped> in version order.
release_version_not_newer() {
  local version="$1" shipped="$2"
  [[ -n "${shipped}" ]] || return 1
  [[ "$(printf '%s\n%s\n' "${version}" "${shipped}" | sort -V | tail -n 1)" == "${shipped}" ]]
}

# Succeed when <version> has already shipped: tagged on the remote, or main's
# VERSION already at or past it (the release merged but the tag is not out
# yet, which is the #1226 window).
release_version_shipped() {
  local version="$1"
  if release_remote_tag_exists "${version}"; then
    RELEASE_SHIPPED_REASON="tag v${version} already exists"
    return 0
  fi
  local main_version
  main_version=$(release_main_version)
  if release_version_not_newer "${version}" "${main_version}"; then
    RELEASE_SHIPPED_REASON="main already carries VERSION ${main_version}"
    return 0
  fi
  return 1
}

# Append key=value to $GITHUB_OUTPUT (or stdout outside Actions).
release_output() {
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf '%s=%s\n' "$1" "$2" >>"${GITHUB_OUTPUT}"
  fi
  printf '  %s=%s\n' "$1" "$2"
}
