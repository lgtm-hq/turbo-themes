#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Shared definitions for the SBOM release checks (issue #1342).
# Sourced by resolve-release-tag.sh, check-sbom-artifact.sh,
# sbom-expected-digests.sh, verify-sbom-file-signatures.sh,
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

# Validates the signer and run binding the signature checks use; exits on
# failure. verify-sbom-file-signatures.sh documents the variables.
require_signature_env() {
  : "${SIGNER_IDENTITY:?SIGNER_IDENTITY is required}"
  : "${WORKFLOW_REF:?WORKFLOW_REF is required}"
  : "${WORKFLOW_SHA:?WORKFLOW_SHA is required}"
  : "${WORKFLOW_TRIGGER:?WORKFLOW_TRIGGER is required}"
  : "${RUN_ID:?RUN_ID is required}"
  local signer_re='^https://github\.com/lgtm-hq/lgtm-ci/\.github/workflows/reusable-sbom\.yml@[0-9a-f]{40}$'
  if [[ ! "${SIGNER_IDENTITY}" =~ ${signer_re} ]]; then
    echo "::error::SIGNER_IDENTITY is not lgtm-ci's reusable-sbom.yml at a commit SHA" >&2
    exit 1
  fi
  if [[ ! "${WORKFLOW_SHA}" =~ ^[0-9a-f]{40}$ || ! "${RUN_ID}" =~ ^[0-9]+$ ]]; then
    echo "::error::WORKFLOW_SHA must be a commit SHA and RUN_ID a number" >&2
    exit 1
  fi
  if [[ ! "${WORKFLOW_REF}" =~ ^refs/(tags|heads)/[A-Za-z0-9._/-]+$ ]]; then
    echo "::error::WORKFLOW_REF is not a tag or branch ref" >&2
    exit 1
  fi
  if [[ "${WORKFLOW_TRIGGER}" != push && "${WORKFLOW_TRIGGER}" != workflow_dispatch ]]; then
    echo "::error::WORKFLOW_TRIGGER must be push or workflow_dispatch" >&2
    exit 1
  fi
}

# Fails unless <dir> passes check-sbom-artifact.sh and its digests equal
# <manifest>, printing the reason. The manifest must already be valid.
require_checked_files() {
  local dir="$1" manifest="$2" found
  if ! found="$(GITHUB_OUTPUT="" "$(dirname "${BASH_SOURCE[0]}")/check-sbom-artifact.sh" "${dir}")"; then
    echo "::error::The directory does not hold exactly the six SBOM files" >&2
    return 1
  fi
  if [[ "${found}" != "${manifest}" ]]; then
    echo "::error::The SBOM files differ from this run's checked artifact" >&2
    return 1
  fi
}

# Prints a valid manifest as sha256sum text lines ("<hex>  <name>"), one per
# file in SBOM_RELEASE_FILES order: the expected-digests format of lgtm-ci's
# reusable-sbom-release-upload.yml (v0.117.0, #1536).
manifest_sha256sum_lines() {
  local manifest="$1" name
  for name in "${SBOM_RELEASE_FILES[@]}"; do
    printf '%s  %s\n' "$(manifest_digest "${manifest}" "${name}")" "${name}"
  done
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
