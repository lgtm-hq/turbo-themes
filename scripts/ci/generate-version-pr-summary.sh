#!/usr/bin/env bash
# Generate a GitHub Step Summary for the Release Version PR workflow.
# Expected env vars: BUMP_NEEDED, NEXT_VERSION, PUSH_FAILED, PUSH_RETRY_TRIGGERED,
# SKIPPED_MERGE_QUEUE
# Revalidation (#1227), all optional:
#   PUBLISH            'false' when revalidate-version-pr.sh decided not to publish
#   REVALIDATE_REASON  Its reason code (already-tagged, stale-base, ...)
#   REVALIDATE_DETAIL  Its explanation
#   PUBLISHED_CLOSED   'true' when verify-published-version-pr.sh closed the PR
#   PUBLISHED_STALE    'true' when the PR landed on a main that had moved
#   PUBLISHED_DETAIL   Its explanation
set -euo pipefail

{
  echo "## Release Version PR Status"
  if [ "${BUMP_NEEDED:-}" = "true" ]; then
    if [ "${PUBLISH:-}" = "false" ]; then
      echo "⏭️ **No-op (${REVALIDATE_REASON:-unknown})** — v${NEXT_VERSION} was not published."
      echo ""
      echo "${REVALIDATE_DETAIL:-}"
    elif [ "${PUBLISHED_CLOSED:-}" = "true" ]; then
      echo "⏭️ **Closed duplicate** — v${NEXT_VERSION} shipped while its PR was being published."
      echo ""
      echo "${PUBLISHED_DETAIL:-}"
    elif [ "${SKIPPED_MERGE_QUEUE:-}" = "true" ]; then
      echo "⏭️ **Skipped** — release branch for v${NEXT_VERSION} is already in the merge queue."
      echo ""
      echo "The queued PR already carries this version bump, so the push was not needed."
      echo "Merging it triggers a fresh run that recomputes the next version."
    elif [ "${PUSH_FAILED:-}" = "true" ]; then
      echo "❌ **Push failed** — release branch for v${NEXT_VERSION} could not be pushed."
      echo ""
      echo "Both the primary push attempt and the transient-error retry failed."
      echo "Check the workflow logs and re-run the workflow once the underlying issue is resolved."
    elif [ "${PUBLISHED_STALE:-}" = "true" ]; then
      echo "⚠️ Version PR for v${NEXT_VERSION} landed on a main that moved during publication."
      echo ""
      echo "${PUBLISHED_DETAIL:-}"
    elif [ "${PUSH_RETRY_TRIGGERED:-}" = "true" ]; then
      echo "⚠️ Version PR created/updated for v${NEXT_VERSION} (recovered via push retry)"
    else
      echo "✅ Version PR created/updated for v${NEXT_VERSION}"
    fi
  else
    echo "✅ No version bump needed"
  fi
} >>"${GITHUB_STEP_SUMMARY}"
