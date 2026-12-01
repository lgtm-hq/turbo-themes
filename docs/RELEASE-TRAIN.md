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

**Process:** the workflow calls lgtm-ci's `reusable-release-version-pr.yml` (#1526). It
computes the next version from the commits since the last tag on the current tip of
`main`, writes it into every version file with its built-in updaters and adds the
release section to `CHANGELOG.md`. Then it runs
`scripts/ci/release-version-update-hook.sh` in a job with no secrets and no token, which
rebuilds the committed artifacts that embed the version. The reusable opens the PR from
`release/v<version>`, assigns the code owner and requests their review.

**Requirements:**

- PR requires manual approval before merge; the reusable never enables auto-merge
  (`auto-merge: false`, as in py-lintro). Version PRs are merged once checked current
  and green. Why it stays off: with auto-merge on, lgtm-ci's "Hold auto-merge off after
  a failure" step turns it off again after a failed run, but it runs only on
  `failure()`, so a cancelled or timed-out run would leave an armed version PR.
- Merge version PRs with **squash**: lgtm-ci recognises the release commit by its
  subject `chore(release): version X.Y.Z` and supports only squash or rebase merges
- Conventional commit rules apply (same as step 2)

**Example Workflow:**

```
main branch push
     ↓
Analyze commits for version bump (features and fixes only)
     ↓
Create version PR (e.g., v0.3.0)
     ↓
Review & Approve
     ↓
Squash-merge version PR → creates git tag v0.3.0
```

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

Main CI pipeline with commit validation and the version sync check

### `.github/workflows/release-version-pr.yml`

A caller of lgtm-ci's `reusable-release-version-pr.yml` (#1526). The reusable reads the
tip of `main` and the tags when the run starts, computes on that tip, and checks again
before it publishes and before it requests review. Every outcome, its `failure-reason`
and its recovery are listed in lgtm-ci's `docs/workflow-contract.md`, section "Live
release state, duplicate-PR guard and recovery"; this repository adds none of its own.

What lgtm-ci writes, with its shared code:

- The version files, with its built-in updaters (`ecosystems: node,python,ruby,swift`,
  `manifests: {"VERSION":"raw"}`): `package.json`, `VERSION`, `python/pyproject.toml`,
  `python/uv.lock`, `python/src/turbo_themes/__init__.py`,
  `lib/turbo-themes/version.rb`, `Gemfile.lock` and
  `swift/Sources/TurboThemes/Version.swift`. `ecosystem-config` points the Python, Ruby
  and Swift updaters at this repository's paths.
- `CHANGELOG.md`: the release section in lgtm-ci's format (Keep a Changelog headings,
  scope in bold, short commit SHA), inserted under `## [Unreleased]`. Anything written
  under `## [Unreleased]` is merged into that section, and the Unreleased section is
  reset to its empty headings. Entries up to 0.44.121 keep their earlier format.

What this repository supplies:

- `scripts/ci/release-version-update-hook.sh`. The build stamps `package.json`'s version
  into the three `tokens.json` files (`$version` and the `$generated` hash) and the
  JavaScript bundles that embed them, so the hook checks that `package.json` holds
  `NEXT_VERSION`, installs with `bun install --frozen-lockfile --ignore-scripts` and
  runs the build. It runs with no secrets and no token; its only extra host is
  `registry.npmjs.org`.
- `hook-allowed-paths`: exactly the files the hook writes. The reusable refuses a hook
  diff that touches any other file; files only the updaters and the changelog step write
  need no entry. `test/release-version-update-hook.test.ts` runs the hook and checks
  that it changes exactly these files. A build change that makes a release write another
  file fails the version PR run until the list is updated.

**Releases happen only for features and fixes**, with lgtm-ci's shared rules (its
`lib/release/conventional.sh` and `lib/release/analyze.sh`); this repository passes no
commit-type lists:

- `feat:` / `feature:` → minor release;
- `fix:` / `bugfix:` / `hotfix:` → patch release;
- a breaking change (`type!:` in the subject, or `BREAKING CHANGE` / `BREAKING-CHANGE`
  in the message, with any type) → minor release: the shared default `max-bump: minor`
  caps it;
- every other type (`docs`, `chore`, `refactor`, `perf`, `style`, `test`, `ci`, `build`,
  `revert`, …) releases nothing and ships with the next release. This includes a
  docs-only change to the README shown on npm or PyPI: the package pages show it from
  the next release on.

PRs are squash-merged, so the PR title is the commit that counts. This repository's
title check (`quality-semantic-pr-title.yml`) accepts `feat` and `fix` of the
release-producing types; `feature`, `bugfix` and `hotfix` are lgtm-ci aliases that the
check does not accept here.

**Recovery:** a green run without a PR states its reason in the summary and needs no
action. A red run names its `failure-reason` and the recovery in its summary and opens
or comments on a `release automation failed` issue. In particular:

- `main` moved while the hook was building (`default-branch-moved`), and any failed
  push, are red runs. Use **"Re-run all jobs"**. "Re-run failed jobs" reuses the old
  base computed by the `prepare` job and fails the same way.
- The workflow's own version PR for another version is still open
  (`other-version-pr-open`): auto-merge is turned off on it and the run stops red.
  **Close** that PR (do not merge it: it would ship the newer commits under its smaller
  version), then "Re-run all jobs".
- lgtm-ci supports only squash or rebase merges of the version PR: it recognises the
  release commit by its subject. This repository squash-merges. A merge commit would
  still be tagged here, because `release-auto-tag.yml` keys on the `package.json`
  change, but it is outside lgtm-ci's contract.

Between the last check and GitHub's merge, commits can still land on `main` and ship
inside the release but outside its changelog. Requiring branches to be up to date before
merging, or a merge queue, for version PRs closes that; it is a repository setting.

Upstream in lgtm-ci, with no local patch:

- the hook job runs without harden-runner's `disable-sudo-and-containers` (#1473 has it
  on this repository's own jobs); lgtm-hq/lgtm-ci#1770 turns it on, and
  `test/release-hook-privileges.test.ts` keeps the hook free of sudo and containers;
- a version-PR job that is cancelled or times out files no failure issue and does not
  turn auto-merge off; the hold covers failed runs only.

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

| Lane                           | Workflow                 | lgtm-ci notifier                        | Tracking key (one open issue)                 |
| ------------------------------ | ------------------------ | --------------------------------------- | --------------------------------------------- |
| Tag creation                   | `release-auto-tag.yml`   | `reusable-main-failure-notifier.yml`    | `main-workflow-failure:release-auto-tag:main` |
| GitHub release and SBOM upload | `release-publish-pr.yml` | `reusable-release-failure-notifier.yml` | `release-failure:release-publish-pr:<tag>`    |
| npm                            | `publish-npm.yml`        | `reusable-release-failure-notifier.yml` | `release-failure:publish-npm:<tag>`           |
| PyPI                           | `publish-python.yml`     | `reusable-release-failure-notifier.yml` | `release-failure:publish-python:<tag>`        |
| RubyGems                       | `publish-gem.yml`        | `reusable-release-failure-notifier.yml` | `release-failure:publish-gem:<tag>`           |

**Tag lanes** (the last four): the notifier runs after every run on a tag and reads each
job's result. A job that failed or timed out files the issue for that tag and lane,
titled `fix(release): tag publish failed: <tag> (<lane>)`, with a table of every job's
result, the run link, the commit, the failed job and step. A later attempt for the same
tag that fails comments on the open issue; one in which every job succeeds or is skipped
closes it with a comment. A green first run files nothing. A run on a branch is not
reported (there is no tag to key on); for `release-publish-pr.yml` a manual run is keyed
on the tag it resolved, and one whose tag did not resolve is not reported.

**Branch lane** (tag creation): the notifier runs only when the job on `main` failed or
timed out, and files the issue titled `fix(ci): main workflow failed: main (<lane>)`; a
later failure comments on it. Neither a green run nor a run whose `package.json` version
is unchanged files an issue. A run that the concurrency group cancels before it starts
runs no job and files nothing. These issues are keyed on `main`, not on the release, and
lgtm-ci's branch notifier never closes them: close the issue by hand with the link of
the run that recovered.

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

**Version PR** (`release-version-pr.yml`) has no `notify-failure` job since the cutover
to lgtm-ci's `reusable-release-version-pr.yml` (#1526). The reusable's own
`report-release-failure` job files or comments on one issue per branch, titled
`fix(release): release automation failed on main (release-version-pr)`, when one of its
jobs failed; the run it links carries the `failure-reason`. It does not report a job
that timed out or was cancelled. Close an open
`main-workflow-failure:release-version-pr:main` issue from the earlier notifier by hand.

**Proof:** the wiring is tested (`test/release-failure-notifier.test.ts`); that an issue
is filed, updated and closed can only be shown by a real run.

### `.github/workflows/publish-npm-test.yml`

Manual publish workflow for pushing test/beta builds to npm under a non-`latest`
dist-tag (for example, `beta`).

## 📋 Release Types

Features and fixes release; every other type ships with the next release. The exact
rules are listed under
[`.github/workflows/release-version-pr.yml`](#githubworkflowsrelease-version-pryml).

## 🚨 Validation Failures

### PR Title Validation Failure

- PR cannot be merged
- Comment posted explaining the issue
- Must fix title to continue

### Commit Message Validation Failure

- CI pipeline fails
- Must fix commit messages
- Use `git rebase -i` to amend commit messages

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
