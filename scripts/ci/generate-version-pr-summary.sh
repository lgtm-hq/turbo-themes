#!/usr/bin/env bash
# Generate a GitHub Step Summary for the Release Version PR workflow.
# Expected env vars: BUMP_NEEDED, NEXT_VERSION, PUSH_FAILED, PUSH_RETRY_TRIGGERED,
# SKIPPED_MERGE_QUEUE
# Revalidation (#1227), all optional:
#   PUBLISH            'false' when revalidation decided not to publish
#   REVALIDATE_REASON  Its reason code (already-tagged, stale-base, main-unstable, ...)
#   REVALIDATE_DETAIL  Its explanation
#   ATTEMPTS           Compute/revalidate units run (more than 1: main moved)
#   PUBLISHED_OWN      'false' when the PR is not this workflow's own version PR
#   PUBLISHED_CLOSED   'true' when the PR was closed as a duplicate
#   PUBLISHED_STALE    'true' when the PR no longer matches main
#   PUBLISHED_DETAIL   Explanation from the post-publication check
set -euo pipefail

published_notes() {
  if [ "${PUBLISHED_OWN:-}" = "false" ]; then
    echo ""
    echo "⚠️ **Not this workflow's PR — left untouched:** ${PUBLISHED_DETAIL:-}"
  elif [ "${PUBLISHED_STALE:-}" = "true" ]; then
    echo ""
    echo "⚠️ **Stale, auto-merge off:** ${PUBLISHED_DETAIL:-}"
  fi
}

{
  echo "## Release Version PR Status"
  if [ "${BUMP_NEEDED:-}" = "true" ]; then
    if [ "${REVALIDATE_REASON:-}" = "main-unstable" ]; then
      echo "❌ **Not published (main-unstable)** — main kept moving while v${NEXT_VERSION} was computed."
      echo ""
      echo "${REVALIDATE_DETAIL:-}"
    elif [ "${PUBLISHED_CLOSED:-}" = "true" ]; then
      # Checked before the no-op branch: an equivalent PR found by a no-op
      # can still be closed as a duplicate by the post-publication check.
      echo "⏭️ **Closed duplicate** — v${NEXT_VERSION} has shipped, so its version PR was closed."
      echo ""
      echo "${PUBLISHED_DETAIL:-}"
    elif [ "${PUBLISH:-}" = "false" ]; then
      echo "⏭️ **No-op (${REVALIDATE_REASON:-unknown})** — v${NEXT_VERSION} was not published."
      echo ""
      echo "${REVALIDATE_DETAIL:-}"
      published_notes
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
    elif [ "${PUBLISHED_STALE:-}" = "true" ] || [ "${PUBLISHED_OWN:-}" = "false" ]; then
      echo "⚠️ Version PR for v${NEXT_VERSION} was published but needs attention."
      published_notes
    elif [ "${PUSH_RETRY_TRIGGERED:-}" = "true" ]; then
      echo "⚠️ Version PR created/updated for v${NEXT_VERSION} (recovered via push retry)"
    else
      echo "✅ Version PR created/updated for v${NEXT_VERSION}"
    fi
    if [ -n "${ATTEMPTS:-}" ] && [ "${ATTEMPTS}" != "1" ]; then
      echo ""
      echo "ℹ️ main moved during generation; the bump was computed ${ATTEMPTS} times, each time on the then-current main."
    fi
  else
    echo "✅ No version bump needed"
  fi
} >>"${GITHUB_STEP_SUMMARY}"
