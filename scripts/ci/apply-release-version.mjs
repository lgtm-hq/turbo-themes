#!/usr/bin/env node
// SPDX-License-Identifier: MIT
/**
 * Write a release version that lgtm-ci's reusable-release-version-pr.yml
 * computed (#1526): VERSION, every platform file (scripts/sync-version.mjs)
 * and the CHANGELOG.md section for the commits since the last tag.
 *
 * It never decides whether to release or which version: the reusable does,
 * and passes the result as NEXT_VERSION to the version-update hook
 * (scripts/ci/release-version-update-hook.sh), which runs this.
 *
 * Usage: NEXT_VERSION=1.2.3 node scripts/ci/apply-release-version.mjs
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateVersion } from '../utils/validation.mjs';
import { generateChangelogEntry, insertChangelogEntry } from './version-bump.mjs';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
const versionFile = join(projectRoot, 'VERSION');
const changelogFile = join(projectRoot, 'CHANGELOG.md');
const syncScript = join(projectRoot, 'scripts', 'sync-version.mjs');

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', cwd: projectRoot }).trim();
}

/** `<sha> <subject>` lines since the latest tag, release commits excluded. */
function commitsSinceLastTag() {
  const lastTag = git(['describe', '--tags', '--abbrev=0']);
  const commits = git(['log', `${lastTag}..HEAD`, '--oneline', '--no-merges'])
    .split('\n')
    .filter(Boolean)
    .filter((commit) => !commit.includes('chore(release):'));
  return { lastTag, commits };
}

function fail(message) {
  console.error(`::error title=apply-release-version::${message}`);
  process.exit(1);
}

function main() {
  const nextVersion = validateVersion(process.env.NEXT_VERSION ?? '');
  const currentVersion = readFileSync(versionFile, 'utf8').trim();
  if (nextVersion === currentVersion) fail(`VERSION is already ${nextVersion}`);

  const { lastTag, commits } = commitsSinceLastTag();
  if (commits.length === 0) fail(`no commits since ${lastTag} to release as ${nextVersion}`);

  const changelog = insertChangelogEntry(
    readFileSync(changelogFile, 'utf8'),
    generateChangelogEntry(commits, nextVersion),
  );
  if (changelog === null) fail('CHANGELOG.md has no "## [Unreleased]" section');

  writeFileSync(versionFile, `${nextVersion}\n`);
  execFileSync('node', [syncScript], { cwd: projectRoot, stdio: 'inherit' });
  writeFileSync(changelogFile, changelog);
  console.log(`Wrote ${currentVersion} -> ${nextVersion} (${commits.length} commits since ${lastTag})`);
}

main();
