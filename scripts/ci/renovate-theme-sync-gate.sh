#!/usr/bin/env bash
# Author gate for the trusted `publish` job of
# .github/workflows/maintenance-renovate-theme-sync.yml.
#
# Runs from the base-branch checkout and reads only values taken from the
# pull_request_target event payload. The job-level `if:` applies the same
# rule; this script re-checks it so the decision is made by base-branch code
# in the job that holds the App token.
#
# The rule (same meaning as the original single-job workflow):
#   - the pull request was opened by renovate[bot];
#   - this event was sent by renovate[bot] (loop guard): Renovate opening,
#     rebasing or force-pushing its branch still regenerates, but a run
#     triggered by the publisher's own commit (sender: the release App's
#     bot account) or by anyone else never publishes. Without this, a
#     dependency that writes a changing value into an allowlisted file
#     would make every bot commit trigger another commit;
#   - the head branch name contains one of the source package names;
#   - the head branch lives in this repository (no forks): the commit is
#     written to the branch of that name in this repository.
#
# Exits 0 when the gate passes, 1 (with a ::error:: annotation) otherwise.
#
# Usage: renovate-theme-sync-gate.sh
#
# Environment:
#   PR_AUTHOR   - github.event.pull_request.user.login
#   SENDER      - github.event.sender.login
#   HEAD_REF    - github.event.pull_request.head.ref
#   HEAD_REPO   - github.event.pull_request.head.repo.full_name
#   BASE_REPO   - github.repository

set -euo pipefail

: "${PR_AUTHOR:?PR_AUTHOR is required}"
: "${SENDER:?SENDER is required}"
: "${HEAD_REF:?HEAD_REF is required}"
: "${HEAD_REPO:?HEAD_REPO is required}"
: "${BASE_REPO:?BASE_REPO is required}"

readonly EXPECTED_AUTHOR='renovate[bot]'
readonly SOURCE_PACKAGES=(primer-primitives catppuccin-palette rose-pine-palette)

fail() {
  echo "::error::Theme sync gate refused: $1" >&2
  exit 1
}

if [[ "$PR_AUTHOR" != "$EXPECTED_AUTHOR" ]]; then
  fail "pull request author '${PR_AUTHOR}' is not ${EXPECTED_AUTHOR}"
fi

if [[ "$SENDER" != "$EXPECTED_AUTHOR" ]]; then
  fail "event sender '${SENDER}' is not ${EXPECTED_AUTHOR}; only Renovate's own pushes regenerate"
fi

if [[ "$HEAD_REPO" != "$BASE_REPO" ]]; then
  fail "head repository '${HEAD_REPO}' is not ${BASE_REPO}"
fi

matched=''
for package in "${SOURCE_PACKAGES[@]}"; do
  if [[ "$HEAD_REF" == *"$package"* ]]; then
    matched="$package"
    break
  fi
done

if [[ -z "$matched" ]]; then
  fail "head branch '${HEAD_REF}' does not name a theme source package"
fi

echo "Theme sync gate passed: ${PR_AUTHOR} on ${HEAD_REF} (${matched})"
