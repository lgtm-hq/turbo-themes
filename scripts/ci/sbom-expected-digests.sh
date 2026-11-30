#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Print the sha256sum lines of the SBOM files the pre-upload check
# verified, for lgtm-ci's uploader to accept only those bytes (issue #1536).
#
# Usage: sbom-expected-digests.sh <dir> <manifest>
#
#   dir       this run's SBOM artifact, after verify-sbom-file-signatures.sh
#             passed on it in the same job
#   manifest  check-sbom-artifact.sh's output for this run's artifact
#
# Fails unless the directory still holds exactly the six files with the
# manifest's digests, the same check the signature verification starts with.
# Prints one "<sha256>  <name>" line per file, as sha256sum writes them, and,
# when GITHUB_OUTPUT is set, writes them to it as the multiline output
# `digests`. reusable-sbom-release-upload.yml (lgtm-ci v0.117.0) takes that
# value as expected-digests: it uploads nothing unless the artifact holds
# exactly these files with these digests.

set -euo pipefail

# shellcheck source=scripts/ci/sbom-release-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/sbom-release-lib.sh"

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <dir> <manifest>" >&2
  exit 2
fi

dir="$1"
manifest="$2"

if ! valid_manifest "${manifest}"; then
  echo "::error::The artifact manifest does not list exactly the six SBOM files" >&2
  exit 1
fi
require_checked_files "${dir}" "${manifest}" || exit 1

lines="$(manifest_sha256sum_lines "${manifest}")"
printf '%s\n' "${lines}"
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  # The lines are 64 hex digits, two spaces and a name from
  # SBOM_RELEASE_FILES, so they cannot contain the delimiter.
  printf 'digests<<SBOM_DIGESTS_EOF\n%s\nSBOM_DIGESTS_EOF\n' "${lines}" >>"${GITHUB_OUTPUT}"
fi
