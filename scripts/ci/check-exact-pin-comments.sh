#!/usr/bin/env bash
# Fail when a SHA-pinned `uses:` line carries a major-only version comment.
# Usage: check-exact-pin-comments.sh [root]
#
# A comment such as `@<40-hex-sha> # v8` names a floating major tag. Upstream
# moves that tag on every release, so the pin validator, which resolves the
# comment and compares it with the pinned SHA, starts failing on its own.
# Pin comments must name the exact tag of the pinned SHA (e.g. `# v8.1.1`).
#
# Scans .github/workflows and .github/actions (YAML and Markdown) under root
# (default: current directory).

set -euo pipefail

ROOT="${1:-.}"
PATTERN='@[0-9a-f]{40}[[:space:]]+#[[:space:]]*v[0-9]+[[:space:]]*$'

paths=()
for dir in "$ROOT/.github/workflows" "$ROOT/.github/actions"; do
  [[ -d "$dir" ]] && paths+=("$dir")
done

if [[ ${#paths[@]} -eq 0 ]]; then
  echo "No .github/workflows or .github/actions directory under $ROOT"
  exit 0
fi

matches="$(grep -rnE --include='*.yml' --include='*.yaml' --include='*.md' \
  "$PATTERN" "${paths[@]}" || true)"

if [[ -n "$matches" ]]; then
  echo "❌ Major-only version comments on SHA pins:"
  echo "$matches"
  echo ""
  echo "Replace each '# vN' with the exact tag of the pinned SHA (e.g. '# v8.1.1')."
  exit 1
fi

echo "✅ All SHA pin comments name an exact version"
