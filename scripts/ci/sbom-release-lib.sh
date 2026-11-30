#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Shared definitions for the SBOM release checks (issue #1342).
# Sourced by resolve-release-tag.sh, check-sbom-artifact.sh,
# verify-sbom-release-assets.sh and verify-sbom-release-signatures.sh.

# The files reusable-sbom.yml produces for formats
# spdx-json,cyclonedx-json,cyclonedx-xml with sign: true, and nothing else.
# shellcheck disable=SC2034 # used by the scripts that source this file
SBOM_RELEASE_FILES=(
  sbom.cyclonedx.json
  sbom.cyclonedx.json.bundle
  sbom.cyclonedx.xml
  sbom.cyclonedx.xml.bundle
  sbom.spdx.json
  sbom.spdx.json.bundle
)

# shellcheck disable=SC2034 # used by the scripts that source this file
SBOM_SIGNED_FILES=(
  sbom.cyclonedx.json
  sbom.cyclonedx.xml
  sbom.spdx.json
)

# Largest accepted SBOM or bundle (today's SBOMs are under 2 MiB).
# shellcheck disable=SC2034 # used by the scripts that source this file
SBOM_MAX_BYTES=$((64 * 1024 * 1024))

# Strict release tag: vMAJOR.MINOR.PATCH, no leading zeros, nothing else.
is_release_tag() {
  [[ "${1-}" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]
}

is_repository() {
  [[ "${1-}" =~ ^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9_.-]+$ && "${1}" != */. && "${1}" != */.. ]]
}

is_sbom_release_file() {
  local name="$1" known
  for known in "${SBOM_RELEASE_FILES[@]}"; do
    [[ "${name}" == "${known}" ]] && return 0
  done
  return 1
}

sha256_of() {
  local out
  if command -v sha256sum >/dev/null 2>&1; then
    out="$(sha256sum -- "$1")"
  else
    out="$(shasum -a 256 -- "$1")"
  fi
  printf '%s\n' "${out%% *}"
}

# Prints the sha256 hex digest the manifest records for a file name. The
# manifest is check-sbom-artifact.sh's output: space-separated name=hex pairs.
manifest_digest() {
  local manifest="$1" name="$2" entry found=""
  for entry in ${manifest}; do
    if [[ "${entry%%=*}" == "${name}" ]]; then
      [[ -z "${found}" ]] || return 1
      found="${entry#*=}"
    fi
  done
  [[ "${found}" =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s\n' "${found}"
}

# Fails unless the manifest names exactly the expected files, once each.
valid_manifest() {
  local manifest="$1" entry count=0 name
  for entry in ${manifest}; do
    count=$((count + 1))
    name="${entry%%=*}"
    is_sbom_release_file "${name}" || return 1
  done
  ((count == ${#SBOM_RELEASE_FILES[@]})) || return 1
  for name in "${SBOM_RELEASE_FILES[@]}"; do
    manifest_digest "${manifest}" "${name}" >/dev/null || return 1
  done
}
