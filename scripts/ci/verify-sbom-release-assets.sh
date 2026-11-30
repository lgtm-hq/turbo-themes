#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Confirm from the GitHub release API that a release carries the
# signed SBOM files (issue #1342).
#
# Usage: verify-sbom-release-assets.sh <owner/repo> <tag>
#
# Requires GH_TOKEN (contents: read is enough) and jq. Fails unless the
# published, non-draft release for exactly <tag> has every SBOM file and its
# Sigstore bundle as an uploaded, non-empty asset, and no other sbom.* asset.
# A workflow artifact is not enough: this reads the release itself.
#
# It does not verify the signatures; see the release body for the cosign
# command.

set -euo pipefail

EXPECTED_ASSETS=(
  sbom.cyclonedx.json
  sbom.cyclonedx.json.bundle
  sbom.cyclonedx.xml
  sbom.cyclonedx.xml.bundle
  sbom.spdx.json
  sbom.spdx.json.bundle
)

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <owner/repo> <tag>" >&2
  exit 2
fi

repo="$1"
tag="$2"

if [[ ! "${repo}" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9_.-]+$ ]]; then
  echo "::error::Repository '${repo}' is not owner/name" >&2
  exit 1
fi
if [[ ! "${tag}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.]+)?$ ]]; then
  echo "::error::Tag '${tag}' is not a release tag (vX.Y.Z)" >&2
  exit 1
fi

if ! release="$(gh api "repos/${repo}/releases/tags/${tag}")"; then
  echo "::error::No release found for tag ${tag} in ${repo}" >&2
  exit 1
fi

release_tag="$(jq -r '.tag_name // ""' <<<"${release}")"
if [[ "${release_tag}" != "${tag}" ]]; then
  echo "::error::The release API returned tag '${release_tag}', expected '${tag}'" >&2
  exit 1
fi
if [[ "$(jq -r '.draft' <<<"${release}")" != "false" ]]; then
  echo "::error::Release ${tag} is a draft" >&2
  exit 1
fi

failed=0
for name in "${EXPECTED_ASSETS[@]}"; do
  asset="$(jq -c --arg n "${name}" '[.assets[] | select(.name == $n)]' <<<"${release}")"
  count="$(jq 'length' <<<"${asset}")"
  if [[ "${count}" != "1" ]]; then
    echo "::error::Release ${tag} has ${count} assets named ${name}, expected 1" >&2
    failed=1
    continue
  fi
  state="$(jq -r '.[0].state' <<<"${asset}")"
  size="$(jq -r '.[0].size' <<<"${asset}")"
  if [[ "${state}" != "uploaded" ]]; then
    echo "::error::Release asset ${name} is in state '${state}', expected 'uploaded'" >&2
    failed=1
  elif [[ ! "${size}" =~ ^[0-9]+$ ]] || ((size == 0)); then
    echo "::error::Release asset ${name} is empty" >&2
    failed=1
  else
    echo "✅ ${name} (${size} bytes)"
  fi
done

expected_json="$(printf '%s\n' "${EXPECTED_ASSETS[@]}" | jq -R . | jq -s .)"
mapfile -t unexpected < <(
  jq -r --argjson want "${expected_json}" \
    '.assets[].name | select(startswith("sbom.")) | select(. as $n | $want | index($n) | not)' \
    <<<"${release}"
)
for name in "${unexpected[@]}"; do
  echo "::error::Release ${tag} has an unexpected SBOM asset: ${name}" >&2
  failed=1
done

if ((failed)); then
  exit 1
fi
echo "Release ${tag} carries all ${#EXPECTED_ASSETS[@]} SBOM assets"
