#!/usr/bin/env bash
# Generate a GitHub Step Summary for the Release Version PR workflow.
# Expected env vars: BUMP_NEEDED, NEXT_VERSION, PUSH_FAILED, PUSH_RETRY_TRIGGERED,
# SKIPPED_MERGE_QUEUE
# Revalidation (#1227), all optional:
#   PUBLISH            'false' when revalidation decided not to publish
#   REVALIDATE_REASON  Its reason code (already-tagged, stale-base, main-unstable, ...)
#   REVALIDATE_DETAIL  Its explanation
#   REVALIDATE_BENIGN  'true' when that decision positively found nothing to
#                      publish; any other no-op is reported as a failure
#   ATTEMPTS           Compute/revalidate units run (more than 1: main moved)
#   CHECK_FAILED       'true' when the pre-publish PR check or the
#                      post-publish verification step itself failed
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
    # Order matters: a closure or a failed push is what happened, even when
    # a revalidation reported publish=false along the way.
    if [ "${PUBLISHED_CLOSED:-}" = "true" ]; then
      echo "⏭️ **Closed duplicate** — v${NEXT_VERSION} has shipped, so its version PR was closed."
      echo ""
      echo "${PUBLISHED_DETAIL:-}"
    elif [ "${PUSH_FAILED:-}" = "true" ]; then
      echo "❌ **Push failed** — release branch for v${NEXT_VERSION} could not be pushed."
      echo ""
      if [ "${PUBLISH:-}" = "false" ]; then
        echo "The retry was not attempted: revalidation reported ${REVALIDATE_REASON:-unknown}. ${REVALIDATE_DETAIL:-}"
      else
        echo "Both the primary push attempt and the transient-error retry failed."
      fi
      echo "Check the workflow logs and re-run the workflow once the underlying issue is resolved."
    elif [ "${PUBLISH:-}" = "false" ] && [ "${REVALIDATE_BENIGN:-}" = "true" ]; then
      echo "⏭️ **No-op (${REVALIDATE_REASON:-unknown})** — v${NEXT_VERSION} was not published."
      echo ""
      echo "${REVALIDATE_DETAIL:-}"
      published_notes
    elif [ "${PUBLISH:-}" = "false" ]; then
      echo "❌ **Not published (${REVALIDATE_REASON:-unknown})** — v${NEXT_VERSION} was not published."
      echo ""
      echo "${REVALIDATE_DETAIL:-}"
    elif [ "${CHECK_FAILED:-}" = "true" ]; then
      # A check that failed before writing its outputs (for example the
      # GitHub API was unavailable) leaves PUBLISH at the earlier decision,
      # so without this branch the summary would claim success.
      echo "❌ **Check failed** — the version PR for v${NEXT_VERSION} was not confirmed."
      echo ""
      echo "The check before publishing or the verification after it failed, so the PR may not exist, or may exist without review and auto-merge."
      echo "Check the workflow logs and re-run the failed run."
      published_notes
    elif [ "${SKIPPED_MERGE_QUEUE:-}" = "true" ]; then
      echo "⏭️ **Skipped** — release branch for v${NEXT_VERSION} is already in the merge queue."
      echo ""
      echo "The queued PR already carries this version bump, so the push was not needed."
      echo "Merging it triggers a fresh run that recomputes the next version."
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
