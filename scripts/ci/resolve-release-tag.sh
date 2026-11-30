#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Resolve and validate the release tag of a Release - Publish PR run
# before any job writes (issue #1342).
#
# Usage: resolve-release-tag.sh <event-name> <ref-type> <ref-name> <input-tag> <owner/repo>
#
#   event-name  github.event_name ("push" or "workflow_dispatch")
#   ref-type    github.ref_type
#   ref-name    github.ref_name
#   input-tag   inputs.tag (empty on push)
#   owner/repo  github.repository
#
# The tag is the pushed tag, or on workflow_dispatch the tag input. It must
# be a strict vX.Y.Z tag that already exists in the repository: the release
# step would otherwise create it at the default branch head. Prints the tag
# and, when GITHUB_OUTPUT is set, writes tag=<tag> to it. Requires GH_TOKEN.

set -euo pipefail

# shellcheck source=scripts/ci/sbom-release-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/sbom-release-lib.sh"

if [[ $# -ne 5 ]]; then
  echo "Usage: $0 <event-name> <ref-type> <ref-name> <input-tag> <owner/repo>" >&2
  exit 2
fi

event="$1"
ref_type="$2"
ref_name="$3"
input_tag="$4"
repo="$5"

case "${event}" in
push)
  if [[ "${ref_type}" != tag ]]; then
    echo "::error::A push release run must be for a tag, not a ${ref_type}" >&2
    exit 1
  fi
  tag="${ref_name}"
  ;;
workflow_dispatch)
  tag="${input_tag}"
  if [[ -z "${tag}" ]]; then
    echo "::error::workflow_dispatch needs the tag input" >&2
    exit 1
  fi
  ;;
*)
  echo "::error::Unsupported event for a release run" >&2
  exit 1
  ;;
esac

if ! is_release_tag "${tag}"; then
  # Never echo an unvalidated value into a workflow command.
  echo "::error::The release tag is not a vX.Y.Z tag" >&2
  printf 'Rejected tag: %q\n' "${tag}" >&2
  exit 1
fi
if ! is_repository "${repo}"; then
  echo "::error::The repository is not owner/name" >&2
  exit 1
fi

if ! ref="$(gh api "repos/${repo}/git/ref/tags/${tag}" --jq .ref)"; then
  echo "::error::Tag ${tag} does not exist in ${repo}; push the tag first" >&2
  exit 1
fi
if [[ "${ref}" != "refs/tags/${tag}" ]]; then
  echo "::error::The API returned ${ref} for tag ${tag}" >&2
  exit 1
fi

echo "${tag}"
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  printf 'tag=%s\n' "${tag}" >>"${GITHUB_OUTPUT}"
fi
