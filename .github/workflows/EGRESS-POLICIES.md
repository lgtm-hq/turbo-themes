# Egress Policy Documentation

This document explains the egress policies used in turbo-themes GitHub Actions
workflows, managed by `step-security/harden-runner`.

## What are Egress Policies?

Egress policies control which external endpoints GitHub Actions workflows can connect
to. By using `step-security/harden-runner`, we:

1. **Block by default** - Prevent unauthorized network access
2. **Allowlist specific endpoints** - Only permit known, necessary connections
3. **Detect anomalies** - Identify unexpected network activity
4. **Improve security** - Reduce supply chain attack surface

## Why Use Egress Policies?

### Security Benefits

1. **Supply Chain Protection**
   - Prevents compromised dependencies from phoning home
   - Blocks data exfiltration attempts
   - Detects malicious packages making unexpected connections

2. **Compliance**
   - Documents all network dependencies
   - Provides audit trail of external connections
   - Meets security requirements for sensitive projects

3. **Monitoring**
   - Alerts on unexpected endpoint access
   - Tracks changes in workflow network behavior
   - Provides visibility into third-party dependencies

4. **Defense in Depth**
   - Additional security layer beyond code review
   - Protects against zero-day exploits
   - Limits blast radius of compromised actions

## Common Endpoints

### GitHub Services

```yaml
allowed-endpoints: >
  github.com:443 api.github.com:443 objects.githubusercontent.com:443
  codeload.github.com:443 release-assets.githubusercontent.com:443
  uploads.github.com:443
```

**Used for:**

- Checking out code
- Downloading artifacts
- Making API calls
- Uploading artifacts
- Creating releases

### npm Registry

```yaml
allowed-endpoints: >
  registry.npmjs.org:443
```

**Used for:**

- Installing dependencies (`npm ci`)
- Publishing packages (`npm publish`)

### Ruby Gems

```yaml
allowed-endpoints: >
  rubygems.org:443 index.rubygems.org:443
```

**Used for:**

- Installing Ruby gems (`bundle install`)

### Codecov

The Coverage & Reporting job in `quality-ci-main.yml` allows:

```yaml
allowed-endpoints: >
  codecov.io:443 api.codecov.io:443 cli.codecov.io:443 uploader.codecov.io:443
```

`codecov/codecov-action` v7.1.1 with this job's inputs contacts:

| Host                                       | Used for                                              | Allowed                   |
| ------------------------------------------ | ----------------------------------------------------- | ------------------------- |
| `cli.codecov.io`                           | CLI binary, version lookup, `SHA256SUM` and its `.sig` | Yes (#1535)               |
| `keybase.io`                               | PGP key that verifies the CLI signature               | No, awaiting approval     |
| `ingest.codecov.io`                        | Upload endpoint of `upload-coverage`                  | No, awaiting approval     |
| Storage host returned by the ingest call   | Report payload (pre-signed `PUT`)                     | Unknown until measured    |
| `o26192.ingest.us.sentry.io`               | CLI telemetry (on unless `disable_telem: true`)       | No                        |

A host that shares an address with an allowed one can appear to work, so check
by name, not by whether past runs passed. `test/quality-ci-coverage-upload.test.ts`
pins the first three rows: it fails when any of them is added to or removed
from the allowlist without updating the test. The storage and telemetry hosts
are not pinned.

### Sigstore (SBOM Signing)

```yaml
allowed-endpoints: >
  fulcio.sigstore.dev:443 rekor.sigstore.dev:443 tuf-repo-cdn.sigstore.dev:443
```

**Used for:**

- Keyless signing with cosign
- Certificate generation (Fulcio)
- Transparency log (Rekor)
- Trust root updates (TUF)

### Syft/Anchore (SBOM Generation)

```yaml
allowed-endpoints: >
  anchore.io:443 toolbox-data.anchore.io:443
```

**Used for:**

- Downloading Syft installer
- Fetching vulnerability data
- Updating SBOM metadata

### OSV-Scanner (Dependency Vulnerability Scanning)

```yaml
allowed-endpoints: >
  api.osv.dev:443 api.deps.dev:443
```

**Used for:**

- Querying the OSV vulnerability database
- Resolving dependency metadata via deps.dev API

## Workflow-Specific Policies

### Security Audit Workflow (OSV-Scanner)

```yaml
# security-dependency-review.yml
allowed-endpoints: >
  api.github.com:443 api.osv.dev:443 api.deps.dev:443
  github.com:443 ghcr.io:443 objects.githubusercontent.com:443
  pkg-containers.githubusercontent.com:443 codeload.github.com:443
```

**Rationale:**

- GitHub: Code checkout, PR comment posting
- GHCR: Pulling the py-lintro Docker image (lintro + osv-scanner)
- OSV: Vulnerability database queries
- deps.dev: Dependency metadata resolution

### Vulnerability Suppression Check

```yaml
# vuln-suppression-check.yml
allowed-endpoints: >
  api.github.com:443 api.osv.dev:443 api.deps.dev:443
  github.com:443 ghcr.io:443 objects.githubusercontent.com:443
  pkg-containers.githubusercontent.com:443 codeload.github.com:443
```

**Rationale:**

- GitHub: Code checkout, PR creation for stale suppression cleanup
- GHCR: Pulling the py-lintro Docker image for probe scans and classification
- OSV: Vulnerability database queries (probe scan without suppressions)
- deps.dev: Dependency metadata resolution

### Quality CI Workflow

```yaml
# quality-ci-main.yml
allowed-endpoints: >
  github.com:443 api.github.com:443 uploads.github.com:443
  pipelines.actions.githubusercontent.com:443 objects.githubusercontent.com:443
  codeload.github.com:443 registry.npmjs.org:443 npmjs.org:443 bun.sh:443
  raw.githubusercontent.com:443 github-releases.githubusercontent.com:443
  release-assets.githubusercontent.com:443 rubygems.org:443 api.rubygems.org:443
  index.rubygems.org:443 bundler.rubygems.org:443 rubygems.global.ssl.fastly.net:443
  cache.ruby-lang.org:443 pypi.org:443 files.pythonhosted.org:443 codecov.io:443
  api.codecov.io:443 cli.codecov.io:443 uploader.codecov.io:443
```

**Rationale:**

- GitHub: Code checkout, artifacts, workflow orchestration
- Bun: Downloading and installing the Bun runtime via `oven-sh/setup-bun`
- npm: Installing and resolving Node.js dependencies
- Ruby: Installing Ruby and Bundler (RubyGems endpoints and Ruby tarball cache)
- Python: Installing Python tooling via `uv` and PyPI
- Codecov: Coverage upload (Coverage & Reporting job; see [Codecov](#codecov))

### Publish Gem Workflow

```yaml
# publish-gem.yml
allowed-endpoints: >
  github.com:443 api.github.com:443 objects.githubusercontent.com:443
  codeload.github.com:443 release-assets.githubusercontent.com:443
  pipelines.actions.githubusercontent.com:443 registry.npmjs.org:443 npmjs.org:443
  cache.ruby-lang.org:443 rubygems-downloads.global.ssl.fastly.net:443 rubygems.org:443
  api.rubygems.org:443 index.rubygems.org:443 bundler.rubygems.org:443
  rubygems.global.ssl.fastly.net:443
```

**Rationale:**

- GitHub: Checkout, workflow coordination, downloading custom actions
- Release assets: GitHub-hosted Ruby toolcache tarballs used by `ruby/setup-ruby`
- npm: Building the companion npm package
- RubyGems endpoints: Bundler installs and gem publishing
- cache.ruby-lang.org: Source tarballs when toolcache misses
- rubygems-downloads.global.ssl.fastly.net: Bundler gem payload download CDN

### Publish Python Workflow

Two jobs (issue #1347), each with its own block-mode allowlist and with sudo and
containers disabled. The build job holds no publishing identity and restores no cache;
the publish job holds `id-token: write` and only verifies and uploads the build job's
artifact.

```yaml
# publish-python.yml → build (contents: read, no id-token, cache: 'false')
allowed-endpoints: >
  api.github.com:443 codeload.github.com:443 files.pythonhosted.org:443
  github-releases.githubusercontent.com:443 github.com:443
  objects.githubusercontent.com:443 pkg-containers.githubusercontent.com:443
  pipelines.actions.githubusercontent.com:443 pypi.org:443
  raw.githubusercontent.com:443 registry.npmjs.org:443
  release-assets.githubusercontent.com:443

# publish-python.yml → publish (contents: read, id-token: write)
allowed-endpoints: >
  github.com:443 objects.githubusercontent.com:443
  pipelines.actions.githubusercontent.com:443 pypi.org:443
  raw.githubusercontent.com:443 release-assets.githubusercontent.com:443
  upload.pypi.org:443
```

**Rationale:**

- build: checkout, the Bun, uv, actionlint and hadolint release downloads (GitHub
  and its release asset hosts, `raw.githubusercontent.com` for setup-uv's version
  manifest), `uv python install`, `uv sync` and the `uv build` backend (PyPI), and a
  cold `bun install` (`registry.npmjs.org`, approved for this job only when the Bun
  package cache was removed). `upload.pypi.org` and `uploads.github.com` were dropped:
  this job uploads nothing to PyPI or to a release.
- publish: a sparse checkout of the release scripts (`github.com`); the uv release
  download (`github.com`, the release asset hosts, `raw.githubusercontent.com` for the
  version manifest; setup-uv's Astral mirror is turned off); the OIDC token request
  (`pipelines.actions.githubusercontent.com`); the trusted-publishing token exchange
  (`pypi.org`) and the upload (`upload.pypi.org`). No package registry: nothing is
  installed. The artifact download uses GitHub Actions endpoints
  (`*.actions.githubusercontent.com`, `*.blob.core.windows.net`) that harden-runner
  allows itself.

### SBOM Generation Workflow

```yaml
# security-sbom.yml + publish-* (lgtm-ci reusable-sbom.yml, egress-preset: sbom)
allowed-endpoints: >
  github.com:443 api.github.com:443 objects.githubusercontent.com:443
  codeload.github.com:443 anchore.io:443 toolbox-data.anchore.io:443
  fulcio.sigstore.dev:443 rekor.sigstore.dev:443 tuf-repo-cdn.sigstore.dev:443
```

**Rationale:**

- GitHub: Code checkout
- Anchore: Syft installation and data
- Sigstore: SBOM signing with cosign

### SBOM Release Jobs

```yaml
# release-publish-pr.yml → resolve-tag (contents: read)
allowed-endpoints: >
  api.github.com:443 github.com:443

# release-publish-pr.yml → sbom-artifact-check (contents: read)
allowed-endpoints: >
  github.com:443

# release-publish-pr.yml → sbom-signature-precheck (contents: read)
allowed-endpoints: >
  github.com:443 release-assets.githubusercontent.com:443
  tuf-repo-cdn.sigstore.dev:443

# release-publish-pr.yml → sbom-release-upload (lgtm-ci
# reusable-sbom-release-upload.yml, egress-preset: github-tooling;
# contents: write)
allowed-endpoints: >
  github.com:443 api.github.com:443 codeload.github.com:443
  objects.githubusercontent.com:443 raw.githubusercontent.com:443
  release-assets.githubusercontent.com:443 uploads.github.com:443
  pipelines.actions.githubusercontent.com:443

# release-publish-pr.yml → sbom-release-verify (contents: read)
allowed-endpoints: >
  api.github.com:443 github.com:443

# release-publish-pr.yml → sbom-signature-verify (contents: read)
allowed-endpoints: >
  api.github.com:443 github.com:443
  release-assets.githubusercontent.com:443 tuf-repo-cdn.sigstore.dev:443
```

**Rationale:**

- resolve-tag: a sparse checkout of its script (`github.com`) and one tag ref read
  (`api.github.com`).
- sbom-artifact-check: a sparse checkout of its script (`github.com`). The artifact
  download uses GitHub Actions endpoints that harden-runner allows itself.
- sbom-signature-precheck: the sparse checkout (`github.com`); the cosign binary
  from its GitHub release (`github.com`, redirected to
  `release-assets.githubusercontent.com`); Sigstore's trust root over TUF
  (`tuf-repo-cdn.sigstore.dev`). The artifact download uses GitHub Actions
  endpoints that harden-runner allows itself; no release API call, so no
  `api.github.com`.
- sbom-release-upload: the lgtm-ci preset as published at the pinned SHA (tooling
  checkout and `gh release upload` to `uploads.github.com`); the caller adds no host.
  The artifact download uses GitHub Actions endpoints that harden-runner allows
  itself.
- sbom-release-verify: a sparse checkout of its script (`github.com`) and one release
  API read (`api.github.com`).
- sbom-signature-verify: the sparse checkout (`github.com`); `gh release download`
  (`api.github.com`, redirected to `release-assets.githubusercontent.com`); the
  cosign binary from its GitHub release (`github.com`, redirected to
  `release-assets.githubusercontent.com`), checked against the SHA-256 pinned in
  `sigstore/cosign-installer`; and Sigstore's trust root over TUF
  (`tuf-repo-cdn.sigstore.dev`). Verification itself is offline: each bundle
  carries its certificate and transparency-log inclusion proof, so neither
  `fulcio.sigstore.dev` nor `rekor.sigstore.dev` is needed. The `sbom` job's lgtm-ci
  preset and the npm publish job already allow both non-GitHub-API hosts.

### npm Publish Workflow

```yaml
# release-publish-pr.yml, publish-npm-test.yml
allowed-endpoints: >
  github.com:443 api.github.com:443 uploads.github.com:443
  objects.githubusercontent.com:443 codeload.github.com:443 registry.npmjs.org:443
```

**Rationale:**

- GitHub: Code checkout, release creation
- npm: Package publishing

### Semantic Release Workflow

```yaml
# release-semantic-release.yml
allowed-endpoints: >
  github.com:443 api.github.com:443 objects.githubusercontent.com:443
  codeload.github.com:443 registry.npmjs.org:443 uploads.github.com:443
```

**Rationale:**

- GitHub: Code checkout, release creation, changelog commits
- npm: Package publishing with semantic-release

### Lighthouse CI Workflow

```yaml
# reporting-lighthouse-ci.yml
allowed-endpoints: >
  github.com:443 api.github.com:443 objects.githubusercontent.com:443
  codeload.github.com:443 registry.npmjs.org:443 playwright.azureedge.net:443
  playwright-akamai.azureedge.net:443 playwright-verizon.azureedge.net:443
```

**Rationale:**

- GitHub: Code checkout
- npm: Installing Lighthouse CI
- Playwright: Downloading browser binaries for E2E tests

### Renovate Theme Sync Workflow

Two workflows (issue #884), each with its own block-mode allowlist:
`maintenance-renovate-theme-sync-generate.yml` (untrusted, `pull_request`) and
`maintenance-renovate-theme-sync-publish.yml` (trusted, `workflow_run`).

```yaml
# generate (untrusted: runs PR-head code, no secrets, sudo and containers off)
allowed-endpoints: >
  github.com:443 registry.npmjs.org:443 release-assets.githubusercontent.com:443

# publish (trusted: main's scripts only, mints the App token)
allowed-endpoints: >
  api.github.com:443 github.com:443
```

**Rationale:**

- generate: narrowed to the hosts a pre-merge run actually contacted (run
  46371668930): checkout and the Bun release download (`github.com`,
  `release-assets.githubusercontent.com`) and `bun install`
  (`registry.npmjs.org`). Artifact upload uses GitHub's Actions endpoints, which
  harden-runner allows itself. Node.js 22 comes from the runner tool cache. Removed
  as never contacted: `api.github.com`, `bun.sh`, `codeload.github.com`,
  `npmjs.org`, `objects.githubusercontent.com`,
  `pkg-containers.githubusercontent.com`, `raw.githubusercontent.com`.
- publish: checkout of main (`github.com`); the pull request, run artifact and
  branch/contents lookups, the cross-run artifact download, App token minting and
  the signed-commit GraphQL call (`api.github.com`; artifact storage is a GitHub
  Actions endpoint that harden-runner allows itself). No package registries:
  nothing is installed or run from the PR.

### All Checks Gate Workflow

`quality-all-checks-gate.yml` calls lgtm-ci `reusable-all-checks-gate.yml` with
`egress-policy: block` and no caller allowlist. The reusable enforces its own
`github-results` preset (GitHub API, checkout hosts and the Actions results
storage hosts) inside harden-runner; this repository adds no endpoint.

### Deploy Pages Workflows

`deploy-pages.yml` is a thin caller of lgtm-ci
`reusable-deploy-site-with-reports` (Model B). Egress is enforced inside the
reusable via `step-security/harden-runner` with `egress-policy: block`. Caller
inputs `allowed-endpoints-build` / `allowed-endpoints-deploy` supply the
allowlists (a non-empty build list replaces the reusable's first harden-runner
allowlist, so it must be complete).

```yaml
# deploy-pages.yml → allowed-endpoints-build (complete list)
allowed-endpoints-build: >
  api.github.com:443
  api.rubygems.org:443
  bun.sh:443
  bundler.rubygems.org:443
  cache.ruby-lang.org:443
  codeload.github.com:443
  files.pythonhosted.org:443
  github-releases.githubusercontent.com:443
  github.com:443
  index.rubygems.org:443
  npmjs.org:443
  objects.githubusercontent.com:443
  pkg-containers.githubusercontent.com:443
  pipelines.actions.githubusercontent.com:443
  pypi.org:443
  raw.githubusercontent.com:443
  release-assets.githubusercontent.com:443
  releases.astral.sh:443
  registry.npmjs.org:443
  rubygems-downloads.global.ssl.fastly.net:443
  rubygems.global.ssl.fastly.net:443
  rubygems.org:443

# deploy-pages.yml → allowed-endpoints-deploy
allowed-endpoints-deploy: >
  api.github.com:443
  github.com:443
  objects.githubusercontent.com:443
  pipelines.actions.githubusercontent.com:443
  release-assets.githubusercontent.com:443
  uploads.github.com:443
```

**Rationale:**

- GitHub: Checkout, cross-workflow artifact download (bundle manifest), Pages OIDC
  deploy, Actions API
- bun/npm: Install and build the Astro site (`scripts/ci/build-pages-site.sh`)
- rubygems/pypi/astral: Retained for monorepo tooling parity with the former
  `setup-env` allowlist
- Contract: see lgtm-ci `docs/pages-publishing.md` (Model B caller permissions /
  egress)

## Adding New Endpoints

### Process

1. **Identify the need**
   - Why is this endpoint required?
   - What service/dependency needs it?
   - Is there an alternative?

2. **Test with audit mode**

   ```yaml
   - name: Harden Runner
     uses: step-security/harden-runner@...
     with:
       egress-policy: audit # Temporarily use audit mode
   ```

3. **Review Step Security dashboard**
   - Check detected network calls
   - Verify endpoint is legitimate
   - Document purpose

4. **Add to allowlist**

   ```yaml
   allowed-endpoints: >
     existing.endpoint.com:443 new-endpoint.com:443  # Add with comment explaining why
   ```

5. **Switch back to block mode**

   ```yaml
   egress-policy: block
   ```

6. **Document in this file**
   - Add to appropriate section
   - Explain rationale
   - Link to service documentation

### Example: Adding a New Service

```yaml
# Before (fails with blocked endpoint)
- name: Harden Runner
  uses: step-security/harden-runner@...
  with:
    egress-policy: block
    allowed-endpoints: >
      github.com:443

# After discovering need for api.newservice.com:443
- name: Harden Runner
  uses: step-security/harden-runner@...
  with:
    egress-policy: block
    allowed-endpoints: >
      github.com:443 api.newservice.com:443  # Required for XYZ integration
```

## Monitoring

### Step Security Dashboard

1. Visit [app.stepsecurity.io](https://app.stepsecurity.io)
2. View your repository
3. Check recent workflow runs
4. Review detected network calls
5. Identify blocked attempts

### GitHub Actions Logs

Blocked attempts appear in workflow logs:

```
Run step-security/harden-runner
Blocked DNS resolution: malicious-domain.com
Blocked connection: 192.168.1.1:443
```

## Exceptions and Special Cases

### Why Not Use Wildcards?

**❌ Bad:**

```yaml
allowed-endpoints: >
  *.github.com:443  # Too broad *:443             # Defeats purpose
```

**✅ Good:**

```yaml
allowed-endpoints: >
  github.com:443 api.github.com:443 objects.githubusercontent.com:443
```

**Rationale:** Wildcards reduce security benefits. Explicitly list each subdomain.

### Temporary Audit Mode

Use audit mode only for:

- Discovering required endpoints for new workflows
- Troubleshooting blocked connections
- Investigating unexpected failures

**Always return to block mode before merging.**

## Troubleshooting

### Workflow Fails with Network Error

1. **Check logs for blocked endpoint**

   ```
   Error: connect ETIMEDOUT
   Blocked connection: example.com:443
   ```

2. **Verify endpoint is legitimate**
   - Is it from a known service?
   - Is it a dependency's dependency?
   - Is it expected for this workflow?

3. **Add to allowlist if legitimate**
   - Update workflow file
   - Document rationale
   - Test again

4. **Investigate if suspicious**
   - Report to security team
   - Check dependency for compromise
   - Review recent changes

### False Positives

Some legitimate services may be blocked:

- CDNs (CloudFront, Fastly)
- Package mirrors
- Docker registries

**Solution:** Add specific endpoints, not wildcards.

## Best Practices

1. **Minimal Allowlist**
   - Only add endpoints you need
   - Remove endpoints you no longer use
   - Regularly audit allowed endpoints

2. **Document Everything**
   - Comment why each endpoint is needed
   - Link to service documentation
   - Note when endpoints were added

3. **Regular Reviews**
   - Quarterly endpoint audits
   - Remove unused services
   - Update documentation

4. **Version Control**
   - Track endpoint changes in git
   - Review in pull requests
   - Require approval for additions

5. **Monitoring**
   - Enable Step Security alerts
   - Check dashboard regularly
   - Investigate anomalies

## Security Incidents

If you detect suspicious network activity:

1. **Immediate Action**
   - Stop the workflow
   - Report to security team
   - Document the incident

2. **Investigation**
   - Check which dependency made the call
   - Review recent dependency updates
   - Search for known vulnerabilities

3. **Remediation**
   - Block the endpoint
   - Update/remove compromised dependency
   - Audit other workflows

4. **Prevention**
   - Strengthen dependency pinning
   - Increase review rigor
   - Enhance monitoring

## Resources

- [Step Security Documentation](https://docs.stepsecurity.io/)
- [Harden-Runner GitHub Action](https://github.com/step-security/harden-runner)
- [Supply Chain Security Guide](https://github.com/ossf/scorecard)
- [GitHub Actions Security Best Practices](https://docs.github.com/en/actions/security-guides)

## Questions?

For questions about egress policies:

- Check workflow file comments
- Review Step Security dashboard
- Consult security team
- Open an issue with the `security` label
