#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Confirm from the GitHub release API that a release carries exactly
# the SBOM files this run checked (issue #1342).
#
# Usage: verify-sbom-release-assets.sh <owner/repo> <tag> <manifest>
#
#   manifest  check-sbom-artifact.sh's output for this run's artifact
#
# Requires GH_TOKEN (contents: read is enough) and jq. Fails unless the
# published, non-draft release for exactly <tag> has exactly the six SBOM and
# bundle files as uploaded assets, no other asset, and each asset's sha256
# digest equals the one recorded for this run's artifact. A workflow artifact
# is not enough: this reads the release itself. Signatures are checked by
# verify-sbom-release-signatures.sh.

set -euo pipefail

# shellcheck source=scripts/ci/sbom-release-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/sbom-release-lib.sh"

if [[ $# -ne 3 ]]; then
  echo "Usage: $0 <owner/repo> <tag> <manifest>" >&2
  exit 2
fi

repo="$1"
tag="$2"
manifest="$3"

if ! is_repository "${repo}"; then
  echo "::error::The repository is not owner/name" >&2
  exit 1
fi
if ! is_release_tag "${tag}"; then
  echo "::error::The release tag is not a vX.Y.Z tag" >&2
  exit 1
fi
if ! valid_manifest "${manifest}"; then
  echo "::error::The artifact manifest does not list exactly the six SBOM files" >&2
  exit 1
fi

if ! release="$(gh api "repos/${repo}/releases/tags/${tag}")"; then
  echo "::error::No release found for tag ${tag} in ${repo}" >&2
  exit 1
fi

release_tag="$(jq -r '.tag_name // ""' <<<"${release}")"
if [[ "${release_tag}" != "${tag}" ]]; then
  echo "::error::The release API returned another tag than ${tag}" >&2
  exit 1
fi
if [[ "$(jq -r '.draft' <<<"${release}")" != "false" ]]; then
  echo "::error::Release ${tag} is a draft" >&2
  exit 1
fi

failed=0
mapfile -t names < <(jq -r '.assets[].name' <<<"${release}")
for name in "${names[@]}"; do
  if ! is_sbom_release_file "${name}"; then
    printf '::error::Release %s has an unexpected asset: %q\n' "${tag}" "${name}" >&2
    failed=1
  fi
done
if ((${#names[@]} != ${#SBOM_RELEASE_FILES[@]})); then
  echo "::error::Release ${tag} has ${#names[@]} assets, expected ${#SBOM_RELEASE_FILES[@]}" >&2
  failed=1
fi

for name in "${SBOM_RELEASE_FILES[@]}"; do
  asset="$(jq -c --arg n "${name}" '[.assets[] | select(.name == $n)]' <<<"${release}")"
  count="$(jq 'length' <<<"${asset}")"
  if [[ "${count}" != "1" ]]; then
    echo "::error::Release ${tag} has ${count} assets named ${name}, expected 1" >&2
    failed=1
    continue
  fi
  state="$(jq -r '.[0].state' <<<"${asset}")"
  size="$(jq -r '.[0].size' <<<"${asset}")"
  digest="$(jq -r '.[0].digest // ""' <<<"${asset}")"
  want="sha256:$(manifest_digest "${manifest}" "${name}")"
  if [[ "${state}" != "uploaded" ]]; then
    echo "::error::Release asset ${name} is in state '${state}', expected 'uploaded'" >&2
    failed=1
  elif [[ ! "${size}" =~ ^[0-9]+$ ]] || ((size == 0)); then
    echo "::error::Release asset ${name} is empty" >&2
    failed=1
  elif [[ "${digest}" != "${want}" ]]; then
    echo "::error::Release asset ${name} has digest '${digest}', this run's artifact has ${want}" >&2
    failed=1
  else
    echo "✅ ${name} (${size} bytes, ${digest})"
  fi
done

if ((failed)); then
  exit 1
fi
echo "Release ${tag} carries exactly the ${#SBOM_RELEASE_FILES[@]} SBOM files of this run"
