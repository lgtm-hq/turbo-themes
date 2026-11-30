#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Shared checks for the PyPI release artifact (issue #1347).
#
# Sourced by seal-python-dist.sh (build job) and verify-python-dist.sh
# (publish job). Needs only bash, python3 from the runner image and a SHA-256
# tool: nothing is installed.

PYTHON_DIST_NAME="turbo_themes"
PYTHON_DIST_SUMS="SHA256SUMS"

# sha256 FILE... : print "<digest>  <file>" lines.
sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$@"
  else
    shasum -a 256 "$@"
  fi
}

# sha256_check SUMS_FILE : verify every line of a checksum file, strictly.
sha256_check() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum --check --strict "$1"
  else
    shasum -a 256 --check --strict "$1"
  fi
}

# indent : print stdin with each line indented by two spaces.
indent() {
  local line
  while IFS= read -r line; do printf '  %s\n' "${line}"; done
}

# expected_python_dist_files VERSION : the wheel and sdist names, one per line.
expected_python_dist_files() {
  printf '%s\n' "${PYTHON_DIST_NAME}-$1-py3-none-any.whl" "${PYTHON_DIST_NAME}-$1.tar.gz"
}

# check_python_dist_layout DIR VERSION [EXTRA...] : DIR holds exactly the
# wheel and sdist for VERSION plus the named extra files, nothing else.
check_python_dist_layout() {
  local dir="$1" version="$2"
  shift 2
  local expected actual
  expected="$({
    expected_python_dist_files "${version}"
    for extra in "$@"; do printf '%s\n' "${extra}"; done
  } | LC_ALL=C sort)"
  actual="$(cd "${dir}" && find . -mindepth 1 -maxdepth 1 -print | sed 's|^\./||' | LC_ALL=C sort)"
  if [[ "${actual}" != "${expected}" ]]; then
    echo "::error::${dir} does not hold exactly the release files for ${version}" >&2
    echo "expected:" >&2
    indent <<<"${expected}" >&2
    echo "found:" >&2
    indent <<<"${actual:-(nothing)}" >&2
    return 1
  fi
  local f
  while IFS= read -r f; do
    if [[ ! -f "${dir}/${f}" || -L "${dir}/${f}" ]]; then
      echo "::error::${dir}/${f} is not a regular file" >&2
      return 1
    fi
  done < <(expected_python_dist_files "${version}")
  # Named extras (the checksum manifest) get the same test as the files.
  for f in "$@"; do
    if [[ ! -f "${dir}/${f}" || -L "${dir}/${f}" ]]; then
      echo "::error::${dir}/${f} is not a regular file" >&2
      return 1
    fi
  done
}

# check_python_dist_metadata DIR VERSION : the Name and Version inside the
# wheel's METADATA and the sdist's PKG-INFO match the expected release.
check_python_dist_metadata() {
  python3 -I - "$1" "$2" "${PYTHON_DIST_NAME}" <<'PY'
import sys
import tarfile
import zipfile
from email.parser import HeaderParser
from pathlib import Path

dist, version, name = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
expected_name = name.replace("_", "-")


def check(label: str, text: str) -> None:
    headers = HeaderParser().parsestr(text)
    got = (headers.get("Name", "").replace("_", "-").lower(), headers.get("Version", ""))
    if got != (expected_name, version):
        sys.exit(f"::error::{label} declares {got[0]} {got[1]}, expected {expected_name} {version}")
    print(f"{label}: {got[0]} {got[1]}")


with zipfile.ZipFile(dist / f"{name}-{version}-py3-none-any.whl") as whl:
    check("wheel METADATA", whl.read(f"{name}-{version}.dist-info/METADATA").decode())

with tarfile.open(dist / f"{name}-{version}.tar.gz") as sdist:
    member = sdist.extractfile(f"{name}-{version}/PKG-INFO")
    if member is None:
        sys.exit("::error::sdist has no PKG-INFO")
    check("sdist PKG-INFO", member.read().decode())
PY
}
