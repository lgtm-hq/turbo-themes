#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Verify the downloaded PyPI release artifact before upload
# (issue #1347, publish job).
#
# Usage: verify-python-dist.sh <dist-dir> <version> <sums-sha256>
#
#   dist-dir     the downloaded artifact
#   version      the release version, taken from the tag by this job
#   sums-sha256  SHA-256 of SHA256SUMS as reported by the build job
#
# Fails unless the directory holds exactly the wheel, the sdist and
# SHA256SUMS for <version>; SHA256SUMS hashes to <sums-sha256> and lists
# exactly those two files; every checksum matches; and the metadata inside
# both files names <version>. Installs and runs nothing from the artifact.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/ci/python-dist-lib.sh
source "${SCRIPT_DIR}/python-dist-lib.sh"

if [[ $# -ne 3 ]]; then
  echo "Usage: $0 <dist-dir> <version> <sums-sha256>" >&2
  exit 2
fi

dist="$1"
version="$2"
expected_sums="$3"

if [[ ! "${expected_sums}" =~ ^[0-9a-f]{64}$ ]]; then
  echo "::error::expected SHA-256 of ${PYTHON_DIST_SUMS} is missing or malformed: '${expected_sums}'" >&2
  exit 1
fi

if [[ ! -d "${dist}" ]]; then
  echo "::error::artifact directory not found: ${dist}" >&2
  exit 1
fi

check_python_dist_layout "${dist}" "${version}" "${PYTHON_DIST_SUMS}"

actual_sums="$(sha256 "${dist}/${PYTHON_DIST_SUMS}" | cut -d' ' -f1)"
if [[ "${actual_sums}" != "${expected_sums}" ]]; then
  echo "::error::${PYTHON_DIST_SUMS} hashes to ${actual_sums}, the build job reported ${expected_sums}" >&2
  exit 1
fi

listed="$(sed -E 's/^[0-9a-f]{64}  //' "${dist}/${PYTHON_DIST_SUMS}" | LC_ALL=C sort)"
if [[ "${listed}" != "$(expected_python_dist_files "${version}" | LC_ALL=C sort)" ]]; then
  echo "::error::${PYTHON_DIST_SUMS} does not list exactly the wheel and sdist for ${version}" >&2
  exit 1
fi

(cd "${dist}" && sha256_check "${PYTHON_DIST_SUMS}")
check_python_dist_metadata "${dist}" "${version}"

echo "✅ Verified ${PYTHON_DIST_NAME} ${version}: checksums match the build job and both files name ${version}"
