#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Stage the built PyPI release files and write their checksums
# (issue #1347, build job).
#
# Usage: seal-python-dist.sh <dist-dir> <out-dir> <version>
#
# Copies the wheel and sdist for <version> from <dist-dir> (the `uv build`
# output) into the new directory <out-dir>, checks that their metadata names
# that version and writes <out-dir>/SHA256SUMS. Fails if a release file is
# missing or <dist-dir> holds any other wheel or sdist. Under GitHub Actions
# it writes the outputs:
#   sums-sha256  SHA-256 of SHA256SUMS; the publish job receives it through
#                `needs` and checks the downloaded artifact against it.
#   version      the release version.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ci/python-dist-lib.sh
source "${SCRIPT_DIR}/python-dist-lib.sh"

if [[ $# -ne 3 ]]; then
  echo "Usage: $0 <dist-dir> <out-dir> <version>" >&2
  exit 2
fi

dist="$1"
out="$2"
version="$3"

if [[ ! -d "${dist}" ]]; then
  echo "::error::dist directory not found: ${dist}" >&2
  exit 1
fi
if [[ -e "${out}" ]]; then
  echo "::error::output directory already exists: ${out}" >&2
  exit 1
fi

built="$(cd "${dist}" && find . -mindepth 1 -maxdepth 1 \( -name '*.whl' -o -name '*.tar.gz' \) -print | sed 's|^\./||' | LC_ALL=C sort)"
if [[ "${built}" != "$(expected_python_dist_files "${version}" | LC_ALL=C sort)" ]]; then
  echo "::error::${dist} does not hold exactly the wheel and sdist for ${version}; found:" >&2
  indent <<<"${built:-(nothing)}" >&2
  exit 1
fi

mkdir -p "${out}"
while IFS= read -r f; do
  if [[ ! -f "${dist}/${f}" || -L "${dist}/${f}" ]]; then
    echo "::error::${dist}/${f} is not a regular file" >&2
    exit 1
  fi
  cp "${dist}/${f}" "${out}/${f}"
done < <(expected_python_dist_files "${version}")

check_python_dist_layout "${out}" "${version}"
check_python_dist_metadata "${out}" "${version}"

(
  cd "${out}"
  # shellcheck disable=SC2046
  sha256 $(expected_python_dist_files "${version}") >"${PYTHON_DIST_SUMS}"
)
sums_sha256="$(sha256 "${out}/${PYTHON_DIST_SUMS}" | cut -d' ' -f1)"

echo "📋 ${PYTHON_DIST_SUMS}:"
cat "${out}/${PYTHON_DIST_SUMS}"
echo "📋 SHA-256 of ${PYTHON_DIST_SUMS}: ${sums_sha256}"

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  {
    echo "sums-sha256=${sums_sha256}"
    echo "version=${version}"
  } >>"${GITHUB_OUTPUT}"
fi
