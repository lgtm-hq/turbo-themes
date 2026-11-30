#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Download a release's SBOM assets and verify their Sigstore
# signatures against the identity and the run that produced them (issue #1342).
#
# Usage: verify-sbom-release-signatures.sh <owner/repo> <tag> <manifest>
#
#   manifest  check-sbom-artifact.sh's output for this run's artifact
#
# Environment (all required):
#   GH_TOKEN          contents: read token for the release download
#   SIGNER_IDENTITY   certificate identity, exactly
#                     https://github.com/lgtm-hq/lgtm-ci/.github/workflows/reusable-sbom.yml@<sha>
#   WORKFLOW_REF      github.ref of this run (certificate GitHub workflow ref)
#   WORKFLOW_SHA      github.sha of this run (certificate GitHub workflow SHA)
#   WORKFLOW_TRIGGER  github.event_name of this run
#   RUN_ID            github.run_id of this run
#
# The downloaded assets must be exactly the files this run checked (sha256
# manifest). Each SBOM must verify with cosign against its bundle for the
# signer identity, the GitHub Actions OIDC issuer, this repository as the
# caller, and this run's ref, commit and trigger. The signing certificate's
# run invocation URI must name this run, so a bundle from another release run
# is rejected even when it was made for the same commit. cosign fetches the
# Sigstore trust root over TUF (tuf-repo-cdn.sigstore.dev).
#
# What this proves: the files were signed by lgtm-ci's reusable-sbom.yml at
# the pinned commit in this run of this repository, and were not changed
# since. It does not prove that an SBOM is complete or accurate.

set -euo pipefail

# shellcheck source=scripts/ci/sbom-release-lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/sbom-release-lib.sh"

readonly OIDC_ISSUER="https://token.actions.githubusercontent.com"

if [[ $# -ne 3 ]]; then
  echo "Usage: $0 <owner/repo> <tag> <manifest>" >&2
  exit 2
fi

repo="$1"
tag="$2"
manifest="$3"

: "${SIGNER_IDENTITY:?SIGNER_IDENTITY is required}"
: "${WORKFLOW_REF:?WORKFLOW_REF is required}"
: "${WORKFLOW_SHA:?WORKFLOW_SHA is required}"
: "${WORKFLOW_TRIGGER:?WORKFLOW_TRIGGER is required}"
: "${RUN_ID:?RUN_ID is required}"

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
signer_re='^https://github\.com/lgtm-hq/lgtm-ci/\.github/workflows/reusable-sbom\.yml@[0-9a-f]{40}$'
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

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
assets="${work}/assets"
mkdir "${assets}"

if ! gh release download "${tag}" --repo "${repo}" --dir "${assets}"; then
  echo "::error::Could not download the assets of release ${tag}" >&2
  exit 1
fi

# The same structural checks as before the upload, and the same digests.
if ! downloaded="$(GITHUB_OUTPUT="" "$(dirname "${BASH_SOURCE[0]}")/check-sbom-artifact.sh" "${assets}")"; then
  echo "::error::The downloaded release assets are not exactly the six SBOM files" >&2
  exit 1
fi
if [[ "${downloaded}" != "${manifest}" ]]; then
  echo "::error::The downloaded release assets differ from this run's checked artifact" >&2
  exit 1
fi

run_uri="https://github.com/${repo}/actions/runs/${RUN_ID}/attempts/"
failed=0
for name in "${SBOM_SIGNED_FILES[@]}"; do
  if ! cosign verify-blob \
    --bundle "${assets}/${name}.bundle" \
    --certificate-identity "${SIGNER_IDENTITY}" \
    --certificate-oidc-issuer "${OIDC_ISSUER}" \
    --certificate-github-workflow-repository "${repo}" \
    --certificate-github-workflow-ref "${WORKFLOW_REF}" \
    --certificate-github-workflow-sha "${WORKFLOW_SHA}" \
    --certificate-github-workflow-trigger "${WORKFLOW_TRIGGER}" \
    "${assets}/${name}"; then
    echo "::error::The signature of ${name} does not verify for this run's identity" >&2
    failed=1
    continue
  fi

  # The certificate cosign just verified is the one in the bundle. Its run
  # invocation URI (OID 1.3.6.1.4.1.57264.1.21) is stored as plain text in
  # the DER. The byte after it can be an ASCII digit, so only the part up to
  # "/attempts/" is compared.
  cert="${work}/${name}.der"
  if ! jq -er '.verificationMaterial.certificate.rawBytes
      // .verificationMaterial.x509CertificateChain.certificates[0].rawBytes' \
    "${assets}/${name}.bundle" | base64 -d >"${cert}"; then
    echo "::error::The bundle of ${name} has no signing certificate" >&2
    failed=1
    continue
  fi
  mapfile -t uris < <(
    LC_ALL=C grep -aoE \
      'https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/actions/runs/[0-9]+/attempts/[0-9]+' \
      "${cert}" | sort -u
  )
  if ((${#uris[@]} != 1)) || [[ "${uris[0]}" != "${run_uri}"* ]]; then
    echo "::error::The certificate of ${name} was not issued to run ${RUN_ID} of ${repo}" >&2
    failed=1
    continue
  fi
  echo "✅ ${name}: signed by ${SIGNER_IDENTITY} in run ${RUN_ID}"
done

if ((failed)); then
  exit 1
fi
echo "All ${#SBOM_SIGNED_FILES[@]} SBOMs of release ${tag} verify for this run"
