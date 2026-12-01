# Workflow Triggers Documentation

This document provides a comprehensive overview of all GitHub Actions workflows in
turbo-themes, their triggers, and purposes.

## Trigger Matrix

| Workflow                        | Push (main) | Push (tags) | Pull Request | Schedule  | Manual | workflow_run |
| ------------------------------- | ----------- | ----------- | ------------ | --------- | ------ | ------------ |
| quality-ci-main                 | ✅          |             | ✅           |           |        |              |
| reusable-sbom                   |             |             |              |           |        | Called       |
| reporting-lighthouse-ci         | ✅          |             | ✅           |           |        |              |
| security-codeql                 | ✅          |             | ✅           | ✅ Weekly |        |              |
| security-dependency-review      | ✅          |             | ✅           | ✅ Weekly | ✅     |              |
| security-sbom                   | ✅          |             | ✅           |           | ✅     |              |
| security-scorecards             | ✅          |             |              | ✅ Weekly | ✅     |              |
| quality-theme-sync              | ✅          |             | ✅           |           |        |              |
| quality-semantic-pr-title       |             |             | ✅           |           |        |              |
| quality-validate-action-pinning | ✅          |             | ✅           |           |        |              |
| quality-all-checks-gate         |             |             | ✅           |           |        |              |
| ai-review                       |             |             | ✅           |           |        |              |
| deploy-pages                    |             |             |              |           | ✅     | ✅           |
| release-version-pr              | ✅          |             |              |           | ✅     |              |
| release-publish-pr              |             | ✅ v*.*.\*  |              |           | ✅     |              |
| publish-python                  |             | ✅ v*.*.\*  |              |           | ✅     |              |
| publish-npm-test                |             |             |              |           | ✅     |              |
| release-auto-tag                |             |             |              |           | ✅     |              |
| maintenance-auto-bump-refs      |             |             |              | ✅ Weekly |        |              |
| pr-labeler                      |             |             | ✅           |           |        |              |
| pr-auto-assign                  |             |             | ✅ (opened, labeled) |           |        |              |

## Workflow Categories

### Quality & Testing

#### quality-ci-main.yml

**Triggers:** Push to main, Pull requests  
**Purpose:** Main CI pipeline with build, test, lint, coverage

**When it runs:**

- Every push to `main` branch
- Every pull request (open, sync, reopen)

**What it does:**

- Matrix builds across Node 20/22 and Ruby 3.3/3.4
- Runs linters (ESLint, lintro, Markdown, Stylelint)
- Executes tests with coverage
- Builds TypeScript and Jekyll site
- Validates HTML
- Reports coverage through lgtm-ci (#1546). The `reporting` job uploads Vitest's
  LCOV report as the `vitest-coverage` artifact; the `coverage` job calls lgtm-ci
  `reusable-coverage.yml`, which writes the run summary, generates the coverage
  badge (`coverage/badge.svg` in its `coverage-report` artifact) and, on
  same-repository pull requests, posts or updates the PR comment under its
  `<!-- lgtm-ci:coverage-report -->` marker. The old local comment used
  `<!-- coverage-report -->`, so a pull request that already had it keeps that
  comment, stale, beside the new one. The `reporting` job also uploads the coverage HTML for
  Pages (`coverage-html`, main only), which stays local until lgtm-ci's
  `coverage-report` artifact carries the HTML report.
- The hand-off upload, and with it the `coverage` job, runs when the CI pipeline
  step succeeded, even if a later check failed; it is skipped after failed tests,
  in a cancelled run and under `act`. The coverage report goes only to this
  run's artifacts and to the lgtm-ci reusable, which runs in this repository's
  own Actions run; no third-party coverage service receives it (Codecov was
  removed in #1535).
- The coverage gate is Vitest's four thresholds in `vitest.config.ts`. The
  reusable's single `threshold` input is left at 0 (off), so lgtm-ci adds no
  second gate; its comment therefore lists the thresholds as 0%.
- Permissions: `reporting` holds `contents: read`; the `coverage` caller grants
  `contents: read` and `pull-requests: write`, which the reusable's comment job
  needs.

#### quality-semantic-pr-title.yml

**Triggers:** Pull requests  
**Purpose:** Validates PR titles follow Conventional Commits

#### quality-theme-sync.yml

**Triggers:** Push to main, Pull requests  
**Purpose:** Validates theme files are in sync

#### quality-validate-action-pinning.yml

**Triggers:** Pull requests (all), Merge queue, Manual  
**Purpose:** Ensures all GitHub Actions use SHA pinning

#### quality-all-checks-gate.yml

**Triggers:** Pull requests (opened, edited, synchronize, reopened,
ready_for_review), Merge queue
**Purpose:** One check, `gate / ✅ All Checks Passed`, that fails while any
other workflow run, check run (any app) or commit status on the PR head is
pending, failed or cancelled (#1269). Calls lgtm-ci
`reusable-all-checks-gate.yml`; the verdict logic and its tests live there.

What it does:

- Success, skipped and neutral pass; failure, cancelled, timed out, action
  required, startup failure, stale and a missing conclusion fail.
- Pending keeps it waiting, and still pending after the 120-minute budget
  fails it.
- A commit with no other check fails, a draft fails at once, and five failed
  API polls in a row fail it.
- Runs of this file are excluded, so it never waits on itself; keep it the
  only caller and the only job in its file.
- It does not run on push to main: there it would wait on release, deploy
  and Lighthouse runs and could mark a main commit red that nothing blocks on.

Limits (fixes are being raised in lgtm-ci; #1269 stays open):

- A cancelled run is accepted once a newer run of the same workflow ran every
  job it left unfinished, and jobs the cancelled run never started are not
  compared.
- A check that first appears, or is re-run red, after the 60-second quiet
  period is not seen by a gate run that already passed.
- Checks reported against another commit, such as `workflow_run` publishers
  that report on main, are not included.
- A check that never starts is invisible to it, so the ruleset's named
  required checks stay.
- After a flaky check is retried green the gate stays red until the gate is
  re-run (a PR edit or a manual re-run), because lgtm-ci's re-run companion is
  not wired here.
- There is no merge-queue rule today, and 22 workflows have no `merge_group`
  trigger (eight of them run on pull requests: ai-review,
  maintenance-renovate-theme-sync-generate, pr-auto-assign, pr-labeler,
  quality-coverage-multi, quality-examples, quality-theme-sync and
  reporting-lighthouse-ci). Turning the queue on
  later would make the gate judge only part of the checks unless those gain
  a `merge_group` trigger first.

#### ai-review.yml

**Triggers:** Pull requests  
**Purpose:** Org AI review via `lgtm-ci` `reusable-ai-review.yml` (`lintro-review[bot]`)

The introducing PR does not run this workflow (GitHub evaluates `pull_request`
YAML from the base ref). The AI Review check appears on later PRs.

### Security

#### security-codeql.yml

**Triggers:** Push to main, Pull requests, Weekly schedule  
**Purpose:** CodeQL security analysis

**Schedule:** Every Sunday at 00:00 UTC

#### security-dependency-review.yml

**Triggers:** Pull requests, Merge groups, Push to main, Weekly schedule, Manual  
**Purpose:** Reviews PR dependency changes (GitHub dependency review) and scans
dependencies for known vulnerabilities (OSV audit)

#### security-sbom.yml

**Triggers:** Push to main, Pull requests, Manual  
**Purpose:** Generates and signs SBOM files

#### security-scorecards.yml

**Triggers:** Push to main, Weekly schedule, Manual  
**Purpose:** OpenSSF Scorecard security analysis (lgtm-ci reusable)

### Deployment

#### deploy-pages.yml

**Triggers:** workflow_run (after Quality Check - CI Pipeline succeeds on `main`),
Manual (workflow_dispatch)  
**Purpose:** Deploys the Astro docs site to GitHub Pages with bundled test reports
via lgtm-ci Model B (`reusable-deploy-site-with-reports`)

**What it does:**

- Checks out the triggering commit (`workflow_run.head_sha`, or `github.sha` on
  dispatch) and builds the Astro site (`scripts/ci/build-pages-site.sh`,
  `ASTRO_BASE=/turbo-themes/`)
- Bundles HTML report artifacts per `.github/pages-bundle-manifest.json`:
  - Coverage → `/coverage/` (`Quality Check - CI Pipeline`)
  - Playwright → `/playwright/` (`Quality Check - E2E Tests`)
  - Lighthouse → `/lighthouse/` (`Reporting - Lighthouse CI`)
  - Examples Playwright → `/playwright-examples/` (`Quality Check - Examples`)
  - Multi-language coverage → `/coverage-python/`, `/coverage-ruby/`,
    `/coverage-swift/` (`Quality Check - Multi-Language Coverage`)
- Deploys one `apps/site/dist` tree to GitHub Pages

**Artifact fallback policy:** `fallback-ref: main` is set explicitly. Path-triggered
workflows (Examples, Multi-Language Coverage) may not run for every `main` commit;
when no run exists for the deploy SHA, lgtm-ci resolves the latest matching
artifacts from `main` (same behavior as the former
`download-test-artifacts.sh`).

**Bundle `strict` vs `require_success` (orthogonal):**

| Flag | Controls |
| --- | --- |
| `require_success` (per bundle) | Which workflow-run conclusions are eligible when looking up an artifact (`true` = success only; `false` = also failure/cancelled/timed_out for `if: always()` uploads) |
| `strict` (manifest / `strict-bundle`) | Whether an unresolved bundle fails the bundle step |

They do not interact: a `require_success: true` entry still only fails the deploy when
`strict: true` and no eligible run/artifact is found (after `fallback-ref`). This
repo sets `"strict": true` so missing critical report destinations fail the deploy
instead of shipping an incomplete Pages site. Multi-language entries keep
`require_success: false` so failed coverage jobs that still uploaded HTML remain
eligible.

**Caller permissions (`actions: write`):** lgtm-ci Model B has no input to disable
same-run Pages artifact pruning (checked at v0.59.0). Bundle download needs only
`actions: read`; `actions: write` is required solely so
`delete-run-pages-artifacts.sh` can delete a stale same-run `github-pages`
artifact before upload (lgtm-ci #415 — without it, reruns hard-fail with
"Artifact count is 2"). The token is the job-scoped `GITHUB_TOKEN` for this
workflow only; least privilege beyond that would need an upstream prune-toggle
in lgtm-ci.

**workflow_dispatch:** Deploys the ref the workflow is run from (`github.sha`).
There is no branch input — select the branch/ref in the Actions UI when
dispatching.

**Concurrency:** Owned by the lgtm-ci reusable
(`pages-${{ github.repository }}-${{ github.ref }}`, `cancel-in-progress: false`)
so deploys queue rather than cancel in-flight Pages uploads.

**Dependencies:** Triggered after CI Pipeline succeeds; report artifacts are pulled
from sibling workflows listed in the bundle manifest.

### Publishing & Releases

#### release-version-pr.yml

**Triggers:** Push to main, Manual (workflow_dispatch) **Purpose:** Create a version
bump PR with CHANGELOG updates

**What it does:**

- Triggered automatically on every push to main (or manually via workflow_dispatch)
- Analyzes conventional commits since last tag to determine version bump
- Revalidates `main`, tags and open version PRs right before publishing, and skips
  stale or already-shipped versions (#1227, see `docs/RELEASE-TRAIN.md`)
- Creates a PR with:
  - Updated package.json version
  - Generated/updated CHANGELOG.md with categorized changes
  - Detailed PR description with commit analysis

**Optimization:** Skips quality gates and build checks (trust-and-skip pattern)

**Conventional Commits Analysis:**

- `feat:` → minor version bump
- `fix:` → patch version bump
- `BREAKING CHANGE` → major version bump
- `docs:`, `style:`, `refactor:`, `perf:`, `test:`, `chore:` → patch version bump

**Use case:** Creates version bump PR for review and approval before tag creation

**Failure issue (#1344):** `notify-failure` calls lgtm-ci
`reusable-main-failure-notifier.yml` when `version-pr` failed or timed out on
`main`, and files or comments on one issue per branch
(`main-workflow-failure:release-version-pr:main`). It never closes it. Delete the job
at the cutover to lgtm-ci's `reusable-release-version-pr.yml` (#1526), which has its
own failure reporting. See `docs/RELEASE-TRAIN.md`, "Release failure issues".

#### release-auto-tag.yml

**Triggers:** Push to main (package.json changes), Manual (workflow_dispatch)
**Purpose:** Automatically create release tags after version PR merge

**What it does:**

- Triggered after version PR is merged to main
- Checks if current package.json version tag exists
- Creates and pushes git tag (e.g., v1.2.3) if missing
- Triggers release-publish-pr workflow for npm publishing

**Optimization:** Skips all quality gates (trust-and-skip pattern) **Speed:** Tag
creation completes in < 2 minutes (was 15-20 minutes before optimization)

**Use case:** Completes the release automation pipeline; manual trigger available for
emergencies

**Failure issue (#1344):** `notify-failure` calls lgtm-ci
`reusable-main-failure-notifier.yml` when `auto-tag` failed or timed out on
`main` (`main-workflow-failure:release-auto-tag:main`). Keyed on the branch because a
failure before the version check has no tag. It never closes the issue.

#### release-publish-pr.yml

**Triggers:** Push tags matching `v*.*.*`, Manual (workflow_dispatch) **Purpose:**
Publish to npm and create GitHub release

**What it does:**

- Triggered when a version tag is created
- Generates and signs SBOM (Software Bill of Materials)
- Performs fresh build for npm publishing
- Publishes to npm with provenance attestation
- Validates the tag first (`resolve-tag`): a strict `vX.Y.Z` tag that already
  exists; manual dispatch never creates a tag
- Creates GitHub release, then attaches signed SBOM files to that exact tag:
  - CycloneDX JSON/XML (with signature bundles)
  - SPDX JSON (with signature bundle)
- Generation and signing run read-only (lgtm-ci `reusable-sbom.yml`) and need no
  release, so they run first. `sbom-artifact-check` checks the artifact holds
  exactly those six files and `sbom-signature-precheck` verifies their signatures
  with cosign. Only then do the two jobs with `contents: write` run:
  `github-release`, then `sbom-release-upload` (lgtm-ci
  `reusable-sbom-release-upload.yml`). `sbom-release-verify` reads the release back
  from the API and `sbom-signature-verify` verifies the published signatures again
- Every SBOM job reads the one artifact the `sbom` job uploaded, by its
  `artifact-id` output. `sbom-signature-precheck` outputs the `sha256sum` lines of
  the files it verified (`scripts/ci/sbom-expected-digests.sh`); the uploader gets
  them as `expected-digests` with `require-expected-digests: true` and uploads
  nothing unless the artifact holds exactly those files with those bytes (lgtm-ci
  v0.117.0, #1536). `replace-existing-assets` stays at its default, `false`
- An SBOM failure holds back the GitHub release too; fix it and re-run the failed
  jobs

**Re-runs after the SBOMs are attached:** use "Re-run failed jobs". It keeps the
`sbom` job's artifact and the verified digests: assets already on the release with the
same bytes are left alone and missing ones are uploaded. "Re-run all jobs" generates
and signs new SBOMs, whose bytes differ (timestamps, document IDs, signatures), so the
upload fails with `release '<tag>' already has an asset '<name>' with different bytes`
and changes nothing. If a failed upload left an asset in state `starter` or `open`,
delete that asset with `gh release delete-asset <tag> <name>` and re-run the failed
jobs.

**To replace a release's SBOMs on purpose:** delete the six SBOM assets with
`gh release delete-asset <tag> <name>`, then "Re-run all jobs" on the tag's original
run (it keeps the tag's ref and commit, which the release body's `cosign` command
names). That run also runs `github-release` again, which rewrites the release body
from the same template. The new files go through the same checks and are uploaded to
the now empty slots. Do not set `replace-existing-assets: true` in the workflow: it deletes each asset
before uploading its replacement, so a failed upload leaves the release without it, and
every later full re-run would replace verified files without review.

**Limits on both recoveries:** GitHub allows a run to be re-run for 30 days after it
first ran, and "Re-run failed jobs" also needs the `sbom` job's artifact, which is kept
for 30 days. After that neither re-run is possible. The only route left is a manual
run of the workflow with the tag as input (`workflow_dispatch`): it generates and
signs new SBOMs under that run's own ref and commit, not the tag push's, and rewrites
the release body so its `cosign` command matches. Delete the six assets first if the
release already has them.

**If a post-upload SBOM check fails:** the uploaded files stay attached; nothing
deletes release assets automatically. The run is red at `🔎 Verify SBOM Release
Assets` or `🔏 Verify SBOM Signatures`, and its log names each failing asset. Compare
`gh release view <tag> --json assets` with the run's checked manifest (the
`🧾 Check SBOM Artifact` log), delete any wrong asset by hand with
`gh release delete-asset <tag> <name>`, and track re-attaching the SBOMs in an issue.
Re-running the whole workflow is not the fix: it rewrites the release body, and while
the assets are still attached its upload fails on the regenerated files' bytes.

**Failure issue (#1344):** the last job, `notify-failure`, needs every other job
and calls lgtm-ci `reusable-release-failure-notifier.yml` with `toJson(needs)`. Any
job that failed or timed out files or updates one issue per tag
(`release-failure:release-publish-pr:<tag>`); a later attempt where every job is
green or skipped closes it. It is keyed on `resolve-tag`'s output, falling back to the
pushed tag; a manual run whose tag did not resolve is not reported. The same job, with
its own key, ends `publish-npm.yml`, `publish-python.yml` and `publish-gem.yml` (tag
refs only). Only this job holds `issues: write`. See `docs/RELEASE-TRAIN.md`,
"Release failure issues", for what each issue means and what is not covered (a PyPI
publish waiting for approval is not reported until the approval is rejected or
expires).

**Optimization:** Skips redundant quality gates (trust-and-skip pattern) **Fresh
Build:** Ensures published package matches exact tagged code

**Requirements:**

- NPM_TOKEN secret must be configured (with "Authorization only" 2FA level)
- Valid npm credentials for @lgtm-hq/turbo-themes

**Example:** Tag `v1.2.3` triggers full publish and release

#### publish-python.yml

**Triggers:** Push tags matching `v*.*.*`, Manual (workflow_dispatch) **Purpose:**
Publish the Python package to PyPI with trusted publishing

**What it does:**

- `build` builds and tests the wheel and sdist with no publishing identity and no
  cache, then uploads them as an artifact with their checksums
- `publish` holds `id-token: write`, verifies the artifact against those checksums
  and uploads it to PyPI. It runs in the protected `pypi` environment

**Approval:** before the `publish` job starts, every PyPI publish needs approval by
a required reviewer of the `pypi` environment and a 5-minute wait timer. The timer
runs from the moment the job is triggered, not from the approval. To approve, open
the run in the Actions tab (it shows "Waiting for review"), choose **Review
deployments**, select `pypi` and **Approve and deploy**. Until then nothing reaches
PyPI. npm and the GitHub release are separate workflows and are not held back.

A rejection fails the job at once. Without an answer, GitHub fails the waiting job
after 30 days, its limit for an environment approval. To publish that version:

- within 30 days of the original run (for example after a rejection), re-run the
  `publish` job ("Re-run failed jobs"); it reuses the sealed build artifact and asks
  for approval again
- after that, which includes every run that expired waiting, run the workflow
  manually on the tag; it rebuilds and asks for approval again

**Failure issue (#1344):** `notify-failure` (lgtm-ci
`reusable-release-failure-notifier.yml`, `release-failure:publish-python:<tag>`)
waits for `publish` like for any needed job, so a publish waiting for approval is not
reported; a rejection is, once the job fails, and so is an approval that expires after
30 days. A waiting-time alert needs an lgtm-ci observer that does not exist yet.

#### publish-npm-test.yml

**Triggers:** Manual (workflow_dispatch) **Purpose:** Test npm publish with custom
dist-tag

**Inputs:**

- `tag` - npm dist-tag (e.g., beta, next, canary)

**Optimization:** Skips quality and build jobs (trust-and-skip pattern), keeps SBOM for
publish testing

**Use case:** Testing publish process with pre-release tags

### Maintenance

#### maintenance-auto-bump-refs.yml

**Triggers:** Weekly schedule  
**Purpose:** Auto-updates action SHA references

**Schedule:** Every Monday at 03:00 UTC

### Reporting

#### reporting-lighthouse-ci.yml

**Triggers:** Push to main, Pull requests  
**Purpose:** Performance analysis with Lighthouse

**What it does:**

- Builds full site
- Runs Lighthouse CI analysis
- Posts results comment on PRs
- Uploads reports as artifacts

### PR Automation

#### pr-labeler.yml

**Triggers:** Pull request opened/synchronized/reopened (pull_request_target)
**Purpose:** Auto-label PRs based on changed file paths

#### pr-auto-assign.yml

**Triggers:** Pull request opened or labeled (pull_request_target)
**Purpose:** Auto-assign a random CODEOWNER to new pull requests

**Concurrency:** none, on purpose (#1352). Renovate and the release bot add
labels seconds after opening a PR. A per-PR group cancelled the `opened` run
(with `cancel-in-progress: true`), and any group cancels all but the newest
pending run, leaving a cancelled check that the all-checks gate (#1269)
counts as failed. Concurrent runs are idempotent because CODEOWNERS names one
individual owner, so every run adds the same assignee. On `labeled` the job
runs only while the PR has no assignee and reports skipped otherwise;
release-bump PRs are always skipped (the release workflow assigns them).

## Workflow Dependencies

### Release Train (Sequential)

```
version PR merged → main
  ↓
release-auto-tag.yml (creates tag)
  ↓ (tag push triggers)
release-publish-pr.yml (publishes to npm)
  └── reusable-sbom (only dependency)
```

### PR Validation (Parallel)

```
PR opened/updated
  ↓ (all run in parallel)
  ├── quality-ci-main.yml
  ├── quality-e2e.yml
  ├── reporting-lighthouse-ci.yml
  ├── quality-semantic-pr-title.yml
  └── ai-review.yml (same-repo PRs only; forks skip)
```

### Main Branch Validation (Parallel)

```
Merge to main
  ↓ (all run in parallel)
  ├── quality-ci-main.yml
  ├── quality-e2e.yml
  ├── reporting-lighthouse-ci.yml
  └── release-version-pr.yml (if release-worthy commits)
```

### Optimized Workflows (Trust-and-Skip)

- `release-version-pr.yml` - No dependencies
- `release-auto-tag.yml` - No dependencies
- `release-publish-pr.yml` - Only SBOM
- `publish-npm-test.yml` - Only SBOM

### Pages Deployment

```
quality-ci-main (workflow_run trigger)
  └── deploy-pages (lgtm-ci Model B)
        ├── build apps/site/dist
        └── bundle artifacts from quality-ci-main, quality-e2e,
            reporting-lighthouse-ci, quality-examples, quality-coverage-multi
            (manifest: .github/pages-bundle-manifest.json; fallback-ref: main)
```

**Note:** Release workflows use the **trust-and-skip pattern** to avoid duplicate
quality checks. All validation happens in PR workflows before code reaches main.

## Manual Workflows

These workflows can only be triggered manually via GitHub UI or API:

1. **publish-npm-test** - Test npm publish
2. **release-auto-tag** - Create version tag
3. **security-sbom** - Generate SBOM (also auto-triggers)

To trigger manually:

1. Go to Actions tab
2. Select workflow
3. Click "Run workflow"
4. Fill in inputs (if any)
5. Click "Run workflow" button

## Concurrency Groups

Workflows use concurrency groups to prevent multiple runs:

- `ci-${{ github.ref }}` - CI pipeline per branch
- `lighthouse-${{ github.ref }}` - Lighthouse per branch
- `sbom-${{ github.ref }}` - SBOM generation per branch
- `pages-coverage` - Coverage deployment (no concurrency)
- `publish-${{ github.ref }}` - Publish per tag
- `semantic-release` - One semantic release at a time
- `ai-review-${{ github.repository }}-${{ github.event.pull_request.number || github.ref }}`
  — reusable AI Review per consuming-repo PR (`cancel-in-progress: true`;
  same-repo PRs only)

**cancel-in-progress:** Most workflows cancel in-progress runs when new commits arrive,
except:

- Publishing workflows (never cancel)
- Release workflows (never cancel)

## Timeouts

All workflows have explicit timeouts to prevent hanging:

- Quality checks: 45 minutes (matrix builds)
- Build workflows: 20 minutes
- SBOM generation: 15 minutes
- Lighthouse: 20 minutes
- Publish: 20 minutes
- Maintenance: 10 minutes

## Adding New Workflows

When creating a new workflow:

1. Choose appropriate triggers
2. Add to this documentation
3. Set explicit timeouts
4. Define concurrency group
5. Use reusable workflows where possible
6. Add harden-runner for security
7. Pin actions to SHA
8. Document in workflow file header

## Questions?

For questions about workflows:

- Check workflow file headers for detailed documentation
- Review `.github/workflows/README.md`
- See `.github/workflows/EGRESS-POLICIES.md` for security
- Open an issue with the `ci` label
