# Release Train Documentation

This document describes the complete release train process for turbo-themes, ensuring
consistent and automated releases.

## 🚂 Release Train Flow

The release train now follows a two-stage PR-based process:

1. **Semantic PR Title** → 2. **Commit Message** → 3. **Version PR** → 4. **Publish PR**
   → 5. **Release**

### 1-2. Semantic PR Title & Commit Message Validation

**Workflows:** `quality-semantic-pr-title.yml`, `quality-ci-main.yml`

**Purpose:** Ensures PR titles follow Conventional Commits format

**Allowed Types:**

- `chore` - Maintenance tasks
- `ci` - CI/CD changes
- `docs` - Documentation updates
- `feat` - New features
- `fix` - Bug fixes
- `perf` - Performance improvements
- `refactor` - Code refactoring
- `revert` - Revert previous changes
- `style` - Code style changes
- `test` - Test updates

**Format:** `type(scope): description`

**Examples:**

- ✅ `feat: add dark mode theme`
- ✅ `fix(auth): resolve login issue`
- ✅ `docs: update installation guide`
- ❌ `Add new feature` (missing type)
- ❌ `feat add dark mode` (missing colon)

**Validation Process:**

1. Extracts commit messages between base branch and PR head
2. Validates each commit against Conventional Commits pattern
3. Ensures consistency with PR title validation rules
4. Reports validation results in CI logs

**Script:** `scripts/ci/validate-commit-messages.sh`

### 3. Version PR Creation

**Workflow:** `release-version-pr.yml` **Trigger:** Push to `main` branch OR manual
trigger (workflow_dispatch)

**Purpose:** Creates a version bump PR for review before tag creation

**Process:**

1. **PR Creation** - Creates a PR with:
   - Updated `package.json` version
   - Updated `package-lock.json`
   - Generated/updated `CHANGELOG.md`

**Requirements:**

- PR requires manual approval before merge
- Conventional commit rules apply (same as step 2)

**Quality Assurance:**

- Skips quality gates and build checks (already validated in PR before merge to main)
- Uses **trust-and-skip pattern**: Protected main branch ensures code quality
- Focuses on version management and changelog generation

**Example Workflow:**

```
main branch push
     ↓
Analyze commits for version bump
     ↓
Create version PR (e.g., v0.3.0)
     ↓
Review & Approve
     ↓
Merge version PR → creates git tag v0.3.0
```

**Configuration:** `.releaserc.json` (used in dry-run mode only)

### 4. Publish PR & Publishing

**Workflows:** `release-publish-pr.yml` **Trigger:** Tag push (`v*.*.*`) OR manual
trigger (workflow_dispatch)

**Purpose:** Publishes package to npm and creates GitHub release

**Process:**

1. **SBOM Generation** - Creates and signs Software Bill of Materials
2. **npm Publish** - Publishes to npm registry with provenance
3. **GitHub Release** - Creates GitHub release with SBOM artifacts

**Quality Assurance:**

- Skips redundant quality gates and build checks
- Uses **trust-and-skip pattern**: Code already validated in PR workflow
- Focuses on publishing and release artifact generation
- Fresh build performed for npm publish ensures package integrity

**Requirements:**

- `NPM_TOKEN` secret must be valid
- npm account must have publish permissions for `@lgtm-hq/turbo-themes`
- 2FA must be set to "Authorization only" level

### 4.5 Auto Tag Creation

**Workflow:** `release-auto-tag.yml` **Trigger:** Push to main with package.json
changes, Manual (workflow_dispatch)

**Purpose:** Automatically creates git tag after version PR merge

**Process:**

1. Detects package.json version change
2. Checks if tag already exists
3. Creates and pushes tag (e.g., v1.2.3)
4. Triggers publish workflow

**Optimization:**

- Skips all quality gates (trust-and-skip pattern)
- Tag creation completes in < 2 minutes (was 15-20 minutes before optimization)
- Uses protected main branch as quality assurance

**Manual Override:**

Available via workflow_dispatch for emergency tag creation:

- `version` - Version to tag (e.g., v1.2.3)
- `prerelease` - Mark as pre-release

**Use case:** Automatically triggered by version PR merge; manual trigger available for
emergencies

## 🚀 CI/CD Optimization Strategy

### Trust-and-Skip Pattern

The release train implements the **trust-and-skip pattern**, an industry best practice
for CI/CD optimization:

**Philosophy:**

- **Comprehensive validation on PRs** - All quality gates, tests, and builds run before
  merge
- **Protected main branch** - Only validated code reaches main
- **Skip redundant checks in release workflows** - Trust PR validation results
- **Focus release workflows** - Dedicated to versioning and publishing tasks

**Benefits:**

- ⚡ **60% faster release workflows** - Eliminated duplicate linting, testing, and
  building
- 💰 **Reduced CI costs** - Fewer compute minutes per release
- 🎯 **Clearer separation of concerns** - PR validation vs. release automation
- 🔒 **Maintained quality** - No reduction in testing coverage

**What Runs Where:**

| Check Type       | PR Workflow | Version PR Workflow | Publish Workflow   |
| ---------------- | ----------- | ------------------- | ------------------ |
| Linting          | ✅          | ❌ (skip)           | ❌ (skip)          |
| Unit Tests       | ✅          | ❌ (skip)           | ❌ (skip)          |
| E2E Tests        | ✅          | ❌ (skip)           | ❌ (skip)          |
| Lighthouse       | ✅          | ❌ (skip)           | ❌ (skip)          |
| TypeScript Build | ✅          | ❌ (skip)           | ✅ (fresh for npm) |
| SBOM Generation  | ✅          | ❌ (skip)           | ✅ (for release)   |

### Separate Test Workflows

Tests are separated into independent workflows for better parallelization:

1. **`quality-ci-main.yml`** - Linting, unit tests, and builds
2. **`quality-e2e.yml`** - End-to-end Playwright tests (3 variants: full, smoke, a11y)
3. **`reporting-lighthouse-ci.yml`** - Performance, accessibility, and SEO analysis

Each workflow runs independently on PRs and main branch, enabling:

- Faster feedback (parallel execution)
- Easier debugging (isolated test failures)
- Selective reruns (only rerun failed workflow)

## 🔄 Workflow Execution Strategy

### Parallel Execution on Main

When code merges to main, multiple workflows trigger simultaneously:

- `quality-ci-main.yml` - Validation
- `quality-e2e.yml` - E2E tests
- `reporting-lighthouse-ci.yml` - Performance analysis
- `release-version-pr.yml` - Version PR creation (if needed)

**This is by design:**

- ✅ Parallel execution is faster than sequential
- ✅ Each workflow has different purpose
- ✅ Isolated failures (one failing doesn't block others)
- ✅ CI resources handle parallelization efficiently

### Sequential Execution in Release Train

After version PR is merged:

1. `release-auto-tag.yml` - Creates tag (< 2 minutes)
2. `release-publish-pr.yml` - Publishes (triggered by tag)
3. `deploy-pages.yml` - Deploys site (after CI completes)

**This is sequential by necessity:**

- Tag must exist before publishing
- Package must be published before announcing
- Fresh build ensures package matches tagged code exactly

## 🔧 Configuration Files

### `.github/workflows/quality-semantic-pr-title.yml`

PR title validation using `lgtm-hq/py-lintro` action

### `.github/workflows/quality-ci-main.yml`

Main CI pipeline with commit validation and release trigger verification

### `.github/workflows/release-version-pr.yml`

Creates the version bump PR after `main` changes pass the quality and build gates.

Publication is revalidated against the remote, not against the run's own checkout
(#1227). `scripts/ci/prepare-version-pr.sh` computes the version, regenerates the
artifacts and revalidates them (`scripts/ci/revalidate-version-pr.sh`) as one unit. A
moved `main` is checked before anything else. If `main` moved, the script resets the
checkout to the current `main`, removes the old base's ignored build output (keeping
`node_modules` only when `bun.lock` and the `package.json` files are unchanged,
otherwise reinstalling), and runs the unit again, up to three times; if `main` is still
moving after that, the job fails (`main-unstable`). That step runs build code, so it has
no token at all and refuses to start if one is set; its git reads are anonymous. The
open-PR check runs next in its own token-bearing step that runs no build code: it
re-reads `main`, fails if `main` moved after the build step, and compares the open PR
with the build step's tree id. Publication is skipped, with the reason in the job
summary, when:

- `v<next>` is already tagged, or `main`'s `VERSION` already carries it
  (`already-tagged`, `already-released`);
- `main` now ends in a release commit whose tag is not created yet or already points at
  it (`released-at-tip`): every change before it ships in that release. If the tag
  already exists on another commit (a late duplicate release commit, #1226), nothing
  will tag this one, so the version is recomputed from it instead. If an earlier
  untagged commit already set the same `VERSION`, it is unclear which commit will be
  tagged, and the job fails (`release-ambiguous`);
- the open PR from `release/version-<next>` into `main` already holds the same tree on
  the same base (`equivalent-pr-open`). Review and auto-merge are still ensured on it.

The push retry revalidates the exact local branch first. Before review and auto-merge,
`scripts/ci/verify-published-version-pr.sh` re-reads `main` and the tags: if the version
shipped, the workflow's own PR is closed as a duplicate; if `main` moved or the PR is
not on the validated base, auto-merge is turned off and the run for the current `main`
refreshes it. PRs not opened by the release bot from the expected branch into `main` are
reported, never changed.

**Recovery:** a no-op run needs no action. After `main-unstable` or `release-ambiguous`
(once the tag exists), re-run the failed run ("Re-run failed jobs"). It starts from its
original, non-release commit, moves to the current `main` and recomputes with the tags
that now exist. Do not start a new `workflow_dispatch` run for this while `main` ends at
a release commit: the release-commit guard skips that run and it ends green without
opening a version PR. `workflow_dispatch` is the right tool only when the tip of `main`
is an ordinary commit that has no version PR. If a duplicate version PR is still open
for a version that has a tag, close it; never delete or move the tag.

### `.github/workflows/release-auto-tag.yml`

Creates a git tag (for example, `v0.4.0`) from the approved version PR when
`package.json` changes are merged to `main`.

### `.github/workflows/release-publish-pr.yml`

Tag-triggered publish workflow that re-runs quality and build checks, generates SBOMs,
publishes to npm, and creates the GitHub release.

The SBOM files are checked and their signatures verified before anything is uploaded.
The upload is bound to those files: lgtm-ci's uploader takes the `sbom` job's artifact
by ID and uploads only files whose SHA-256 the pre-upload verification recorded (#1536).
It never replaces an asset that is already on the release with different bytes.

**Recovery:** after a failed SBOM job, re-run the failed run with "Re-run failed jobs".
It reuses the verified artifact; assets already attached with the same bytes are skipped
and missing ones are uploaded. Do not use "Re-run all jobs" once SBOM files are
attached: it generates new SBOMs with different bytes, and the upload fails without
changing the release. To replace a release's SBOMs on purpose, delete the six SBOM
assets (`gh release delete-asset <tag> <name>`) and then "Re-run all jobs" on the tag's
original run. Both re-runs are possible only for 30 days after the run, while GitHub
still allows re-runs and still keeps the SBOM artifact; after that a manual run with the
tag is the only route.
[TRIGGERS.md](../.github/workflows/TRIGGERS.md#release-publish-pryml) has the details,
including incomplete assets left by a failed upload.

### `.github/workflows/publish-python.yml`

Tag-triggered PyPI publish. The `build` job builds the wheel and sdist without a
publishing identity; the `publish` job verifies them and uploads them with trusted
publishing from the protected `pypi` environment.

Each PyPI publish needs two things before the `publish` job starts: approval by a
required reviewer of that environment, and a 5-minute wait timer. The timer runs from
the moment the job is triggered, not from the approval, so an approval given after five
minutes starts the job at once. To approve, open the run in the Actions tab, choose
**Review deployments**, select `pypi` and **Approve and deploy**. Until someone
approves, nothing is uploaded to PyPI; the npm publish and GitHub release run in
`release-publish-pr.yml` and do not wait for it.

A rejection fails the job at once. Without an answer, GitHub fails the waiting job after
30 days, its limit for an environment approval. Recovery depends on when you come back:

- Within 30 days of the original run (for example after a rejection): re-run the
  `publish` job ("Re-run failed jobs"). It reuses the sealed build artifact and asks for
  approval again.
- After that, which includes every run that expired waiting: run `publish-python.yml`
  manually on the tag. It rebuilds and asks for approval again.

### Release failure issues

Every release lane files a GitHub issue when it fails (#1344), through one of lgtm-ci's
two notifier workflows. Each lane ends with a `notify-failure` job (named "Report
release failure") that needs every other job of its workflow, so nothing waits on it: a
failed notifier turns the run red but never turns a failed job green. It is the only job
in its workflow with `issues: write`, and it checks out no code of this repository,
restores no cache and gets no secrets. It runs only in this repository
(`github.repository` check), so a fork's runs file nothing.

**What is filed:** failures and timeouts (a job that hits its `timeout-minutes` ends
`cancelled` without cancelling the run). That is why the branch lanes' conditions match
both `failure` and `cancelled`. Whether a manually cancelled run is filed is unproven
and is being raised with lgtm-ci: it passes this repository's condition, but lgtm-ci's
notifier job may then be skipped because the run is cancelled.

| Lane                           | Workflow                 | lgtm-ci notifier                        | Tracking key (one open issue)                   |
| ------------------------------ | ------------------------ | --------------------------------------- | ----------------------------------------------- |
| Version PR                     | `release-version-pr.yml` | `reusable-main-failure-notifier.yml`    | `main-workflow-failure:release-version-pr:main` |
| Tag creation                   | `release-auto-tag.yml`   | `reusable-main-failure-notifier.yml`    | `main-workflow-failure:release-auto-tag:main`   |
| GitHub release and SBOM upload | `release-publish-pr.yml` | `reusable-release-failure-notifier.yml` | `release-failure:release-publish-pr:<tag>`      |
| npm                            | `publish-npm.yml`        | `reusable-release-failure-notifier.yml` | `release-failure:publish-npm:<tag>`             |
| PyPI                           | `publish-python.yml`     | `reusable-release-failure-notifier.yml` | `release-failure:publish-python:<tag>`          |
| RubyGems                       | `publish-gem.yml`        | `reusable-release-failure-notifier.yml` | `release-failure:publish-gem:<tag>`             |

**Tag lanes** (the last four): the notifier runs after every run on a tag and reads each
job's result. A job that failed or timed out files the issue for that tag and lane,
titled `fix(release): tag publish failed: <tag> (<lane>)`, with a table of every job's
result, the run link, the commit, the failed job and step. A later attempt for the same
tag that fails comments on the open issue; one in which every job succeeds or is skipped
closes it with a comment. A green first run files nothing. A run on a branch is not
reported (there is no tag to key on); for `release-publish-pr.yml` a manual run is keyed
on the tag it resolved, and one whose tag did not resolve is not reported.

**Branch lanes** (version PR and tag creation): the notifier runs only when the job on
`main` failed or timed out, and files the issue titled
`fix(ci): main workflow failed: main (<lane>)`; a later failure comments on it. A green
run, a no-op and the release-commit skip file nothing. A run that the concurrency group
cancels before it starts runs no job and files nothing. These issues are keyed on
`main`, not on the release, and lgtm-ci's branch notifier never closes them: close the
issue by hand with the link of the run that recovered.

**What to do with an issue:** follow the recovery section of the lane above
(`release-version-pr.yml`, `release-publish-pr.yml`, `publish-python.yml`). For tag
creation, a run that failed before pushing the tag can be repeated with "Re-run failed
jobs", or with the manual trigger and the version. For npm and RubyGems, "Re-run failed
jobs" repeats the publish; a version that already reached the registry cannot be
published again, so check the registry first. The issue body itself carries lgtm-ci's
generic recovery tiers, not these steps (see "Not covered" below).

**Not covered yet** (upstream in lgtm-ci, #1344 stays open for them):

- A PyPI publish left waiting for the `pypi` environment approval. The notifier waits
  for the `publish` job like for any other job, so nothing is filed until the approval
  is rejected or GitHub expires it after 30 days. lgtm-ci has no observer for pending
  approvals.
- The recovery steps of this document in the issue body: neither notifier takes a
  recovery text or link from the caller.
- Closing a branch-lane issue when a later run succeeds.
- A manually cancelled run: lgtm-ci's branch notifier job has no `always()`, so it is
  probably skipped once the run is cancelled; neither notifier has been seen to report
  one.

The version PR lane's notifier goes away at the cutover to lgtm-ci's
`reusable-release-version-pr.yml` (#1526), which reports its own failures under
`release-automation-failure:release-version-pr:main`. Close an open
`main-workflow-failure:release-version-pr:main` issue by hand at that point.

**Proof:** the wiring is tested (`test/release-failure-notifier.test.ts`); that an issue
is filed, updated and closed can only be shown by a real run.

### `.github/workflows/publish-npm-test.yml`

Manual publish workflow for pushing test/beta builds to npm under a non-`latest`
dist-tag (for example, `beta`).

## 📋 Release Types

### Major Release (`v2.0.0`)

Triggered by:

- `BREAKING CHANGE:` in commit message
- `feat!:` with breaking change description

### Minor Release (`v1.2.0`)

Triggered by:

- `feat:` commits

### Patch Release (`v1.1.1`)

Triggered by:

- `fix:` commits
- `perf:` commits
- `refactor:` commits
- `revert:` commits
- `build:` commits

### No Release

These commit types do not trigger releases:

- `docs:` - Documentation updates
- `style:` - Code style changes
- `test:` - Test updates
- `ci:` - CI/CD changes
- `chore:` - Maintenance tasks

## 🚨 Validation Failures

### PR Title Validation Failure

- PR cannot be merged
- Comment posted explaining the issue
- Must fix title to continue

### Commit Message Validation Failure

- CI pipeline fails
- Must fix commit messages
- Use `git rebase -i` to amend commit messages

### Release Trigger Verification

- Informational only
- Shows whether commits will trigger a release
- Does not block PR merging

## 🔍 Troubleshooting

### Commit Messages Don't Match PR Title

1. Ensure commit messages follow same format as PR title
2. Use `git rebase -i` to amend commit messages
3. Force push to update PR

### Release Not Triggered

1. Check commit types against release rules
2. Ensure commits are on `main` branch
3. Verify the version PR and auto-tag workflows ran successfully:
   - `release-version-pr.yml` created a version PR
   - `release-auto-tag.yml` created a `v*.*.*` tag after the version PR was merged

### Tag Created But No Release

1. Look for an open issue with the tag in its title (see "Release failure issues"): each
   lane that failed on the tag has one, with the run link and the failed job
2. Check `release-publish-pr.yml` workflow (for tagged releases) or
   `publish-npm-test.yml` (for manual test publishes)
3. Verify npm token permissions and that `NPM_TOKEN` is configured in repository secrets
4. Check that the GitHub release job completed and attached SBOM artifacts correctly

## 📚 Best Practices

### For Contributors

1. **Use Conventional Commits** - Follow the format strictly
2. **Match PR Title to Commits** - Ensure consistency
3. **Test Locally** - Run `bun run ci:quick` before pushing
4. **Review Release Impact** - Understand what your changes will trigger
5. **Run E2E Tests When Touching UI/Theme Logic** - Use `bun run e2e:ci` (no retries by
   default) to catch flakes locally instead of relying on CI.

### For Maintainers

1. **Monitor Release Workflows** - Ensure they run successfully
2. **Review SBOM Signatures** - Verify security artifacts
3. **Check npm Publishing** - Verify package availability
4. **Update Documentation** - Keep this guide current
5. **Watch for E2E Failures** - Playwright runs in CI with retries disabled; any failure
   (including flaky tests) will fail the workflow and should be investigated before
   releasing.

## 🔗 Related Documentation

- [CONTRIBUTING.md](../CONTRIBUTING.md) - Contribution guidelines
- [CI-REQUIREMENTS.md](../docs/CI-REQUIREMENTS.md) - CI pipeline details
- [LOCAL-CI-SETUP.md](../docs/LOCAL-CI-SETUP.md) - Local development setup
- [Workflows README](../.github/workflows/README.md) - Workflow documentation
- [E2E TESTING](../docs/E2E-TESTING.md) - End-to-end testing and flakiness policy
