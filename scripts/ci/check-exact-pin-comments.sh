#!/usr/bin/env bash
# Fail when a SHA-pinned `uses:` line carries a floating version comment.
# Usage: check-exact-pin-comments.sh [root]
#
# A comment such as `@<40-hex-sha> # v8` (or `# v8.1`) names a floating tag.
# Upstream moves that tag on every release, so the pin validator, which
# resolves the comment and compares it with the pinned SHA, starts failing on
# its own. Pin comments must name the exact tag of the pinned SHA
# (e.g. `# v8.1.1`).
#
# Flags a one- or two-part version after the SHA, with or without a quote
# around the reference, a `v` prefix or trailing text.
#
# Scans .github/workflows and .github/actions (YAML and Markdown) under root
# (default: current directory). Exit codes: 0 clean, 1 floating comment found,
# 2 nothing to scan or the scan itself failed.

set -euo pipefail

ROOT="${1:-.}"
PATTERN="@[0-9a-f]{40}[\"']?[[:space:]]+#[[:space:]]*[vV]?[0-9]+(\\.[0-9]+)?([^.0-9]|\$)"

paths=()
for dir in "$ROOT/.github/workflows" "$ROOT/.github/actions"; do
  [[ -d "$dir" ]] && paths+=("$dir")
done

if [[ ${#paths[@]} -eq 0 ]]; then
  echo "❌ No .github/workflows or .github/actions directory under $ROOT" >&2
  exit 2
fi

status=0
matches="$(grep -rnE --include='*.yml' --include='*.yaml' --include='*.md' \
  "$PATTERN" "${paths[@]}")" || status=$?

if [[ $status -gt 1 ]]; then
  echo "❌ Scan failed (grep exit $status); refusing to report success" >&2
  exit 2
fi

if [[ -n "$matches" ]]; then
  echo "❌ Floating version comments on SHA pins:"
  echo "$matches"
  echo ""
  echo "Replace each comment with the exact tag of the pinned SHA (e.g. '# v8.1.1')."
  exit 1
fi

echo "✅ All SHA pin comments name an exact version"
