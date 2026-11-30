#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Verify the Sigstore signatures of a directory of SBOM files against
# the identity and the run that produced them (issue #1342).
#
# Usage: verify-sbom-file-signatures.sh <owner/repo> <dir> <manifest>
#
#   dir       the six SBOM and bundle files: this run's artifact before the
#             upload, or the downloaded release assets after it
#   manifest  check-sbom-artifact.sh's output for this run's artifact
#
# Environment (all required):
#   SIGNER_IDENTITY   certificate identity, exactly
#                     https://github.com/lgtm-hq/lgtm-ci/.github/workflows/reusable-sbom.yml@<sha>
#   WORKFLOW_REF      github.ref of this run (certificate GitHub workflow ref)
#   WORKFLOW_SHA      github.sha of this run (certificate GitHub workflow SHA)
#   WORKFLOW_TRIGGER  github.event_name of this run
#   RUN_ID            github.run_id of this run
#
# The directory must hold exactly the files this run checked (sha256
# manifest). Each SBOM must verify with cosign against its bundle for the
# signer identity, the GitHub Actions OIDC issuer, this repository as the
# caller, and this run's ref, commit and trigger. The signing certificate's
# run invocation URI must name this run, so a bundle from another run is
# rejected even when it was made for the same commit. cosign fetches the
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
  echo "Usage: $0 <owner/repo> <dir> <manifest>" >&2
  exit 2
fi

repo="$1"
assets="$2"
manifest="$3"

if ! is_repository "${repo}"; then
  echo "::error::The repository is not owner/name" >&2
  exit 1
fi
if ! valid_manifest "${manifest}"; then
  echo "::error::The artifact manifest does not list exactly the six SBOM files" >&2
  exit 1
fi
require_signature_env

# The same structural checks as the artifact check, and the same digests.
if ! found="$(GITHUB_OUTPUT="" "$(dirname "${BASH_SOURCE[0]}")/check-sbom-artifact.sh" "${assets}")"; then
  echo "::error::The directory does not hold exactly the six SBOM files" >&2
  exit 1
fi
if [[ "${found}" != "${manifest}" ]]; then
  echo "::error::The SBOM files differ from this run's checked artifact" >&2
  exit 1
fi

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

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
echo "All ${#SBOM_SIGNED_FILES[@]} SBOMs verify for this run"
