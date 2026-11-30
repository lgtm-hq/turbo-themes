#!/usr/bin/env bash
# Stage the regenerated *.synced.ts files for upload by the untrusted
# generate workflow, .github/workflows/maintenance-renovate-theme-sync-generate.yml.
#
# Copies src/themes/packs/*.synced.ts from the head checkout into an empty
# staging directory, keeping the repo-relative layout so the artifact's entry
# names are the repository paths the publish job validates. Only regular
# files are copied. The publish job validates the artifact again and does not
# trust anything done here.
#
# Usage: renovate-theme-sync-stage.sh <head-checkout-dir> <staging-dir>

set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <head-checkout-dir> <staging-dir>" >&2
  exit 2
fi

readonly SOURCE_ROOT="$1"
readonly STAGING_ROOT="$2"
readonly PACKS_DIR='src/themes/packs'

if [[ -e "$STAGING_ROOT" ]]; then
  echo "::error::Staging directory already exists: ${STAGING_ROOT}" >&2
  exit 1
fi

mkdir -p -- "${STAGING_ROOT}/${PACKS_DIR}"

count=0
shopt -s nullglob
for source in "${SOURCE_ROOT}/${PACKS_DIR}"/*.synced.ts; do
  if [[ -L "$source" || ! -f "$source" ]]; then
    echo "::error::Not a regular file: ${source#"${SOURCE_ROOT}/"}" >&2
    exit 1
  fi
  cp -- "$source" "${STAGING_ROOT}/${PACKS_DIR}/"
  count=$((count + 1))
done

if [[ "$count" -eq 0 ]]; then
  echo "::error::No ${PACKS_DIR}/*.synced.ts files found under ${SOURCE_ROOT}" >&2
  exit 1
fi

echo "Staged ${count} synced theme file(s) in ${STAGING_ROOT}"
