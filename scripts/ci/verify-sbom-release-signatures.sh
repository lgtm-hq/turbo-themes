#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Download a release's SBOM assets and verify their Sigstore
# signatures with verify-sbom-file-signatures.sh (issue #1342).
#
# Usage: verify-sbom-release-signatures.sh <owner/repo> <tag> <manifest>
#
#   manifest  check-sbom-artifact.sh's output for this run's artifact
#
# Requires GH_TOKEN (contents: read) for the download and the environment
# verify-sbom-file-signatures.sh documents. The published assets must be exactly
# the files this run checked and verified before the upload.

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
require_signature_env

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

if ! gh release download "${tag}" --repo "${repo}" --dir "${work}"; then
  echo "::error::Could not download the assets of release ${tag}" >&2
  exit 1
fi

"$(dirname "${BASH_SOURCE[0]}")/verify-sbom-file-signatures.sh" "${repo}" "${work}" "${manifest}"
echo "Release ${tag} carries the SBOMs this run signed and verified"
