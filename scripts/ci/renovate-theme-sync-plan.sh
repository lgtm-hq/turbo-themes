#!/usr/bin/env bash
# Decide whether the trusted `publish` job of
# .github/workflows/maintenance-renovate-theme-sync-publish.yml should commit.
#
# Inputs are the validated files written by renovate_theme_sync_extract.py
# and the head SHA from the workflow_run event payload (never from the
# artifact). Uses only read-only API calls with the job's GITHUB_TOKEN; the
# App token is minted later, and only when this script says to commit.
#
#   1. If the PR branch head is no longer the run's head SHA, skip: a newer
#      push started its own run, which regenerates from the new head.
#      (The signed commit also passes expected-head, so a move after this
#      check is still refused server-side.)
#   2. Compare each validated file's git blob SHA with the blob at the head
#      SHA. Only files that differ are committed. A file that does not exist
#      at the head SHA is refused. No diff means no commit and no token.
#
# Usage: renovate-theme-sync-plan.sh <validated-file-list>
#
# Environment:
#   GH_TOKEN     - read-only token (the job's GITHUB_TOKEN)
#   REPOSITORY   - owner/repo (github.repository)
#   BRANCH       - PR head branch (github.event.workflow_run.head_branch)
#   HEAD_SHA     - github.event.workflow_run.head_sha
#   GITHUB_OUTPUT - receives commit=true|false and a multi-line files output
#
# Paths in the list are read relative to the current directory.

set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <validated-file-list>" >&2
  exit 2
fi

readonly LIST_FILE="$1"
readonly PACKS_DIR='src/themes/packs'

: "${GH_TOKEN:?GH_TOKEN is required}"
: "${REPOSITORY:?REPOSITORY is required}"
: "${BRANCH:?BRANCH is required}"
: "${HEAD_SHA:?HEAD_SHA is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

if [[ ! "$HEAD_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error::HEAD_SHA is not a full commit SHA: ${HEAD_SHA}" >&2
  exit 1
fi

write_outputs() {
  local commit="$1"
  shift
  local delimiter
  delimiter="EOF_$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
  {
    echo "commit=${commit}"
    echo "files<<${delimiter}"
    if [[ $# -gt 0 ]]; then
      printf '%s\n' "$@"
    fi
    echo "${delimiter}"
  } >>"$GITHUB_OUTPUT"
}

current_head="$(gh api "repos/${REPOSITORY}/branches/${BRANCH}" --jq '.commit.sha')"
if [[ "$current_head" != "$HEAD_SHA" ]]; then
  echo "::notice::${BRANCH} moved from ${HEAD_SHA} to ${current_head}; skipping, the run for the new head regenerates."
  write_outputs false
  exit 0
fi

# Map of path -> blob SHA at the head commit. Only regular files count; a
# path that is missing, or is any other entry type (a symlink, say), is not
# in the map and is refused below.
head_listing="$(gh api "repos/${REPOSITORY}/contents/${PACKS_DIR}?ref=${HEAD_SHA}" \
  --jq '.[] | select(.type == "file") | [.path, .sha] | @tsv')"
declare -A head_blobs=()
while IFS=$'\t' read -r path sha; do
  if [[ -n "$path" ]]; then
    head_blobs["$path"]="$sha"
  fi
done <<<"$head_listing"

changed=()
while IFS= read -r path; do
  [[ -z "$path" ]] && continue
  if [[ -z "${head_blobs[$path]:-}" ]]; then
    # A sync only rewrites files that already exist. A new pack file is added
    # by a person together with its importer, never by a dependency bump, so
    # a path missing at the head is refused rather than signed and committed.
    echo "::error::${path} is not a regular file at ${HEAD_SHA}; refusing to add new files" >&2
    exit 1
  fi
  local_sha="$(git hash-object --no-filters -- "$path")"
  if [[ "${head_blobs[$path]}" != "$local_sha" ]]; then
    echo "Changed: ${path}"
    changed+=("$path")
  fi
done <"$LIST_FILE"

if [[ ${#changed[@]} -eq 0 ]]; then
  echo "No theme sync changes; nothing to commit."
  write_outputs false
  exit 0
fi

echo "${#changed[@]} synced theme file(s) to commit on ${BRANCH} at ${HEAD_SHA}"
write_outputs true "${changed[@]}"
