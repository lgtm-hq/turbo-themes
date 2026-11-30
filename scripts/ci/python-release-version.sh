#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Print the Python release version named by the triggering git ref.
#
# Usage: python-release-version.sh <ref-type> <ref-name>
#
#   ref-type  github.ref_type ("tag" or "branch")
#   ref-name  github.ref_name (for example v0.44.109)
#
# The PyPI release is bound to its tag (issue #1347): a run on a branch,
# including a manual dispatch from one, fails here. To re-publish a release,
# dispatch the workflow on its tag. Prints the version without the leading v.

set -euo pipefail

if [[ $# -ne 2 ]]; then
  echo "Usage: $0 <ref-type> <ref-name>" >&2
  exit 2
fi

ref_type="$1"
ref_name="$2"

if [[ "${ref_type}" != "tag" ]]; then
  echo "::error::PyPI releases run on a release tag, not on ${ref_type} '${ref_name}'. Dispatch the workflow on the tag." >&2
  exit 1
fi

if [[ ! "${ref_name}" =~ ^v([0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.]+)?)$ ]]; then
  echo "::error::Tag '${ref_name}' is not a release tag (vX.Y.Z)" >&2
  exit 1
fi

echo "${BASH_REMATCH[1]}"
