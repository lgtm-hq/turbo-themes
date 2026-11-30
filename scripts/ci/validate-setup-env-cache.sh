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
#
# The former bun-packages mode (Bun package download cache only) was removed
# with the PyPI build/publish split (issue #1347): Bun does not re-verify
# cached packages against bun.lock, so no publishing job may restore them.
#
# Any other value fails the job, so a typo cannot silently enable caching.

set -euo pipefail

mode="${1:-}"

case "${mode}" in
true | false)
  echo "setup-env cache mode: ${mode}"
  ;;
*)
  echo "::error::setup-env input 'cache' must be true or false (got '${mode}')" >&2
  exit 1
  ;;
esac
