#!/usr/bin/env bash
# Trusted gate for .github/workflows/maintenance-renovate-theme-sync-publish.yml
# (issue #884).
#
# Runs from main's checkout in a `workflow_run` job. Every value it trusts
# comes from the workflow_run event payload or the GitHub API, never from the
# artifact or anything the generate run produced. All values arrive through
# environment variables, never through ${{ }} interpolation into shell.
#
# Hard refusals (exit 1, ::error::) - the job-level `if:` should already have
# filtered these, so reaching one means something is inconsistent:
#   - the run is not the generate workflow (path) or not a pull_request run;
#   - the run did not conclude with success;
#   - the run's actor or triggering actor is not renovate[bot]. This is also
#     the loop guard: the publisher's own commit is pushed by the release
#     App, so the generate run it triggers is never published;
#   - the head repository is not this repository (forked PR);
#   - the head branch does not name a theme source package;
#   - the head SHA or run id is malformed;
#   - the open PR for the branch is not Renovate's, or is from elsewhere;
#   - the run does not hold exactly one unexpired artifact of the expected
#     name, recorded for this run and this head SHA.
#
# Soft skips (exit 0, proceed=false): no open PR for the branch any more, or
# the PR head has moved past the run's head SHA (for example a stale re-run).
#
# Usage: renovate-theme-sync-gate.sh
#
# Environment (github.event.workflow_run.* unless noted):
#   BASE_REPO             - github.repository
#   RUN_ID                - .id
#   RUN_EVENT             - .event
#   RUN_CONCLUSION        - .conclusion
#   RUN_PATH              - .path
#   RUN_ACTOR             - .actor.login
#   RUN_TRIGGERING_ACTOR  - .triggering_actor.login
#   RUN_HEAD_REPO         - .head_repository.full_name
#   RUN_HEAD_BRANCH       - .head_branch
#   RUN_HEAD_SHA          - .head_sha
#   GH_TOKEN              - read-only token (actions: read, pull-requests: read)
#   GITHUB_OUTPUT         - receives proceed, pr-number and artifact-id

set -euo pipefail

for var in BASE_REPO RUN_ID RUN_EVENT RUN_CONCLUSION RUN_PATH RUN_ACTOR \
  RUN_TRIGGERING_ACTOR RUN_HEAD_REPO RUN_HEAD_BRANCH RUN_HEAD_SHA GH_TOKEN \
  GITHUB_OUTPUT; do
  if [[ -z "${!var:-}" ]]; then
    echo "::error::${var} is required" >&2
    exit 1
  fi
done

readonly EXPECTED_ACTOR='renovate[bot]'
readonly GENERATE_WORKFLOW='.github/workflows/maintenance-renovate-theme-sync-generate.yml'
readonly ARTIFACT_NAME='renovate-theme-sync'
readonly SOURCE_PACKAGES=(primer-primitives catppuccin-palette rose-pine-palette)

fail() {
  echo "::error::Theme sync gate refused: $1" >&2
  exit 1
}

skip() {
  echo "::notice::Theme sync publish skipped: $1"
  echo "proceed=false" >>"$GITHUB_OUTPUT"
  exit 0
}

[[ "$RUN_PATH" == "$GENERATE_WORKFLOW" ]] ||
  fail "triggering workflow '${RUN_PATH}' is not ${GENERATE_WORKFLOW}"
[[ "$RUN_EVENT" == 'pull_request' ]] ||
  fail "triggering event '${RUN_EVENT}' is not pull_request"
[[ "$RUN_CONCLUSION" == 'success' ]] ||
  fail "generate run concluded '${RUN_CONCLUSION}', not success"
[[ "$RUN_ACTOR" == "$EXPECTED_ACTOR" ]] ||
  fail "generate run actor '${RUN_ACTOR}' is not ${EXPECTED_ACTOR}"
[[ "$RUN_TRIGGERING_ACTOR" == "$EXPECTED_ACTOR" ]] ||
  fail "generate run triggering actor '${RUN_TRIGGERING_ACTOR}' is not ${EXPECTED_ACTOR}"
[[ "$RUN_HEAD_REPO" == "$BASE_REPO" ]] ||
  fail "head repository '${RUN_HEAD_REPO}' is not ${BASE_REPO}"
[[ "$RUN_HEAD_SHA" =~ ^[0-9a-f]{40}$ ]] ||
  fail "head SHA is not a full commit SHA: ${RUN_HEAD_SHA}"
[[ "$RUN_ID" =~ ^[0-9]+$ ]] ||
  fail "run id is not numeric: ${RUN_ID}"

matched=''
for package in "${SOURCE_PACKAGES[@]}"; do
  if [[ "$RUN_HEAD_BRANCH" == *"$package"* ]]; then
    matched="$package"
    break
  fi
done
[[ -n "$matched" ]] ||
  fail "head branch '${RUN_HEAD_BRANCH}' does not name a theme source package"

# Resolve the pull request from the API, by branch in this repository.
owner="${BASE_REPO%%/*}"
pulls="$(gh api -X GET "repos/${BASE_REPO}/pulls" \
  -f state=open -f "head=${owner}:${RUN_HEAD_BRANCH}" -f per_page=100 \
  --jq '.[] | [.number, .user.login, .head.repo.full_name, .head.ref, .head.sha] | @tsv')"
pr_count=0
if [[ -n "$pulls" ]]; then
  pr_count="$(printf '%s\n' "$pulls" | wc -l | tr -d ' ')"
fi
if [[ "$pr_count" -eq 0 ]]; then
  skip "no open pull request for ${RUN_HEAD_BRANCH}"
fi
[[ "$pr_count" -eq 1 ]] ||
  fail "${pr_count} open pull requests for ${RUN_HEAD_BRANCH}, expected one"
IFS=$'\t' read -r pr_number pr_author pr_head_repo pr_head_ref pr_head_sha <<<"$pulls"
[[ "$pr_author" == "$EXPECTED_ACTOR" ]] ||
  fail "pull request #${pr_number} author '${pr_author}' is not ${EXPECTED_ACTOR}"
[[ "$pr_head_repo" == "$BASE_REPO" && "$pr_head_ref" == "$RUN_HEAD_BRANCH" ]] ||
  fail "pull request #${pr_number} head ${pr_head_repo}:${pr_head_ref} does not match the run"
if [[ "$pr_head_sha" != "$RUN_HEAD_SHA" ]]; then
  skip "pull request #${pr_number} head moved from ${RUN_HEAD_SHA} to ${pr_head_sha}"
fi

# Exactly one artifact of the expected name, recorded for this run and SHA.
artifacts="$(gh api -X GET "repos/${BASE_REPO}/actions/runs/${RUN_ID}/artifacts" \
  -f "name=${ARTIFACT_NAME}" -f per_page=100 \
  --jq '.artifacts[] | [.id, .name, .expired, .workflow_run.id, .workflow_run.head_sha] | @tsv')"
artifact_count=0
if [[ -n "$artifacts" ]]; then
  artifact_count="$(printf '%s\n' "$artifacts" | wc -l | tr -d ' ')"
fi
[[ "$artifact_count" -eq 1 ]] ||
  fail "run ${RUN_ID} has ${artifact_count} artifacts named ${ARTIFACT_NAME}, expected one"
IFS=$'\t' read -r artifact_id artifact_name expired artifact_run artifact_sha <<<"$artifacts"
[[ "$artifact_id" =~ ^[0-9]+$ && "$artifact_name" == "$ARTIFACT_NAME" ]] ||
  fail "unexpected artifact record: ${artifact_id} ${artifact_name}"
[[ "$expired" == 'false' ]] || fail "artifact ${artifact_id} has expired"
[[ "$artifact_run" == "$RUN_ID" && "$artifact_sha" == "$RUN_HEAD_SHA" ]] ||
  fail "artifact ${artifact_id} belongs to run ${artifact_run} at ${artifact_sha}, not run ${RUN_ID} at ${RUN_HEAD_SHA}"

{
  echo "proceed=true"
  echo "pr-number=${pr_number}"
  echo "artifact-id=${artifact_id}"
} >>"$GITHUB_OUTPUT"
echo "Theme sync gate passed: PR #${pr_number} (${matched}) at ${RUN_HEAD_SHA}, artifact ${artifact_id}"
