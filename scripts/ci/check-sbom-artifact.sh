#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Check the downloaded SBOM artifact before it is attached to a
# release (issue #1342).
#
# Usage: check-sbom-artifact.sh <artifact-dir>
#
# lgtm-ci's reusable-sbom-release-upload.yml attaches every file in the
# artifact with `gh release upload --clobber`, so this fails unless the
# artifact holds exactly the six expected regular files at its top level: no
# other or hidden file, no directory, no symlink, nothing empty or oversized.
# actions/download-artifact has already extracted the artifact's zip, so
# these limits apply to the extracted files, not to the archive. Prints the
# sha256 manifest (space-separated name=hex pairs, sorted) and,
# when GITHUB_OUTPUT is set, writes manifest=<manifest> to it so later jobs
# can compare the release assets with what was checked here.

set -euo pipefail

# shellcheck source=scripts/ci/sbom-release-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/sbom-release-lib.sh"

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <artifact-dir>" >&2
  exit 2
fi

dir="$1"
if [[ -L "${dir}" || ! -d "${dir}" ]]; then
  echo "::error::SBOM artifact directory not found" >&2
  exit 1
fi

failed=0
count=0
while IFS= read -r -d '' path; do
  count=$((count + 1))
  name="${path#"${dir}"/}"
  if ! is_sbom_release_file "${name}"; then
    printf '::error::Unexpected entry in the SBOM artifact: %q\n' "${name}" >&2
    failed=1
  elif [[ -L "${path}" ]]; then
    echo "::error::${name} is a symlink" >&2
    failed=1
  elif [[ ! -f "${path}" ]]; then
    echo "::error::${name} is not a regular file" >&2
    failed=1
  fi
done < <(find "${dir}" -mindepth 1 -print0)

for name in "${SBOM_RELEASE_FILES[@]}"; do
  if [[ ! -e "${dir}/${name}" && ! -L "${dir}/${name}" ]]; then
    echo "::error::${name} is missing from the SBOM artifact" >&2
    failed=1
  fi
done
if ((count != ${#SBOM_RELEASE_FILES[@]})); then
  echo "::error::The SBOM artifact holds ${count} entries, expected ${#SBOM_RELEASE_FILES[@]}" >&2
  failed=1
fi
((failed == 0)) || exit 1

manifest=""
for name in "${SBOM_RELEASE_FILES[@]}"; do
  size="$(wc -c <"${dir}/${name}" | tr -d ' ')"
  if ((size == 0 || size > SBOM_MAX_BYTES)); then
    echo "::error::${name} has ${size} bytes, expected 1 to ${SBOM_MAX_BYTES}" >&2
    failed=1
    continue
  fi
  manifest+="${manifest:+ }${name}=$(sha256_of "${dir}/${name}")"
done
((failed == 0)) || exit 1

echo "${manifest}"
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  printf 'manifest=%s\n' "${manifest}" >>"${GITHUB_OUTPUT}"
fi
