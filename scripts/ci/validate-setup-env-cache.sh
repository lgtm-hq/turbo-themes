#!/usr/bin/env bash
# Validate the `cache` input of .github/actions/setup-env (issue #1473).
#
# Usage: validate-setup-env-cache.sh <cache-mode>
#
#   true         restore and save every tool cache (Bun binary, Bun package
#                download cache, uv, Bundler). For jobs without registry,
#                Pages or App credentials.
#   false        restore and save nothing. Use in every job that holds a
#                registry, Pages or App credential.
#   bun-packages restore only the Bun package download cache, by exact lock
#                file key. A documented exception, not a safe mode: Bun does
#                not re-verify cached packages against bun.lock.
#
# Any other value fails the job, so a typo cannot silently enable caching.

set -euo pipefail

mode="${1:-}"

case "${mode}" in
true | false | bun-packages)
  echo "setup-env cache mode: ${mode}"
  ;;
*)
  echo "::error::setup-env input 'cache' must be true, false or bun-packages (got '${mode}')" >&2
  exit 1
  ;;
esac
