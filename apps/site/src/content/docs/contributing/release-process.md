---
title: Release Process
description: How Turbo Themes versions and releases are managed.
category: contributing
order: 4
prev: contributing/testing
---

# Release Process

This document describes how Turbo Themes versions and releases are managed.

## Versioning

Turbo Themes follows [Semantic Versioning](https://semver.org/). The version comes from
the Conventional Commit titles of the PRs merged since the last release (PRs are
squash-merged, so the PR title is the commit that counts):

- `feat:` → **MINOR** (1.0.0 → 1.1.0);
- `fix:` → **PATCH** (1.0.0 → 1.0.1);
- a breaking change (`type!:`, or `BREAKING CHANGE` in the message) → **MINOR** as well:
  releases are capped at minor, so a major release is a deliberate maintainer decision;
- every other type (`docs`, `chore`, `refactor`, `perf`, `test`, `ci`, …) releases
  nothing and ships with the next release.

## Release Schedule

There is no fixed schedule: every merged `feat` or `fix` PR leads to a version PR.

## Release Channels

| Channel | Purpose             | npm Tag  |
| ------- | ------------------- | -------- |
| Stable  | Production-ready    | `latest` |
| Beta    | Pre-release testing | `beta`   |
| Canary  | Bleeding edge       | `canary` |

## For Maintainers

### Creating a Release

Releases are automated; versions are never bumped or tagged by hand.

1. **Merge a `feat` or `fix` PR** into `main`.
2. **Review the version PR.** The `release-version-pr.yml` workflow computes the next
   version, writes it into every version file, adds the release section to
   `CHANGELOG.md`, rebuilds the committed bundles and opens a version PR.
3. **Merge the version PR.** `release-auto-tag.yml` tags the release (for example,
   `v1.2.3`).
4. **Publishing follows the tag:** the npm package, the RubyGems gem, the PyPI package
   and the GitHub release (Swift Package).

The
[release train documentation](https://github.com/lgtm-hq/turbo-themes/blob/main/docs/RELEASE-TRAIN.md)
covers each workflow, the recovery from a failed run and the required secrets.

### Changelog Format

```markdown
## [1.2.3] - 2024-01-15

### Added

- New Catppuccin Mocha variant (#123)

### Changed

- Improved contrast ratio in Dracula theme (#124)

### Fixed

- Fixed FOUC in Safari (#125)

### Deprecated

- Legacy storage key migration (will be removed in v2.0)
```

### Hotfix Process

For critical bug fixes:

1. Open a PR to `main` titled `fix: ...`
2. After merge, review and merge the version PR it produces (a patch release)

## Package Distribution

### npm (JavaScript/TypeScript)

```bash
npm publish
```

Published to: https://www.npmjs.com/package/@lgtm-hq/turbo-themes

### RubyGems (Jekyll)

```bash
gem build turbo-themes.gemspec
gem push turbo-themes-1.2.3.gem
```

Published to: https://rubygems.org/gems/turbo-themes

### PyPI (Python)

```bash
cd python
python -m build
twine upload dist/*
```

Published to: https://pypi.org/project/turbo-themes/

### Swift Package

Swift packages are distributed via GitHub releases. The package manifest
(`Package.swift`) points to the repository.

## Breaking Changes

When introducing breaking changes:

1. Document in CHANGELOG with migration guide
2. Add deprecation warnings in previous minor version
3. Update documentation
4. Consider providing codemods for automated migration

### Example Migration Guide

````markdown
## Migrating from v1.x to v2.0

### Token Renames

The following tokens have been renamed:

| Old Name             | New Name               |
| -------------------- | ---------------------- |
| `--turbo-bg-primary` | `--turbo-bg-base`      |
| `--turbo-fg-primary` | `--turbo-text-primary` |

### Storage Key Change

The localStorage key changed from `bulma-theme-flavor` to `turbo-theme`. Migration is
automatic, but you can manually migrate:

```js
const old = localStorage.getItem('bulma-theme-flavor');
if (old) {
  localStorage.setItem('turbo-theme', old);
  localStorage.removeItem('bulma-theme-flavor');
}
```
````

## Pre-release Testing

### Beta Release

The release train publishes stable versions only. A maintainer publishes a beta by
running the `publish-npm-test.yml` workflow manually with the `beta` dist-tag.

Install with:

```bash
npm install @lgtm-hq/turbo-themes@beta
```

### Canary Release

A canary is published the same way, with the `canary` dist-tag.

Install with:

```bash
npm install @lgtm-hq/turbo-themes@canary
```

## Rollback Procedure

If a release has critical issues:

1. **Unpublish** (within 72 hours on npm):

   ```bash
   npm unpublish @lgtm-hq/turbo-themes@1.2.3
   ```

2. **Or release a fixed patch**: merge a `fix:` PR and its version PR.

3. **Deprecate** (if can't unpublish):

   ```bash
   npm deprecate @lgtm-hq/turbo-themes@1.2.3 "Critical bug, please upgrade to 1.2.4"
   ```

## Release Checklist

- [ ] All tests passing
- [ ] Version PR reviewed (version files and changelog)
- [ ] Documentation updated
- [ ] Breaking changes documented
- [ ] Migration guide (if needed)
- [ ] Release notes written
- [ ] Tag created by `release-auto-tag.yml`
- [ ] Packages published
- [ ] GitHub release created
- [ ] Announcement posted

## Questions?

If you have questions about the release process, open an issue or discussion on GitHub.
