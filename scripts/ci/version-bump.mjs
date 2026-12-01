/**
 * CHANGELOG.md section rendering for release PRs.
 *
 * Whether a release happens, and which version it gets, is decided by lgtm-ci's
 * reusable-release-version-pr.yml (features and fixes only, #1526). This module
 * only renders the commits since the last tag into this repository's changelog
 * format; scripts/ci/apply-release-version.mjs writes it.
 */

// Configuration
const CONFIG = {
  majorKeywords: ['BREAKING CHANGE', 'BREAKING CHANGES'],
  // Note: These patterns match by commit type, not literal prefix
  // The matching logic uses parseCommit() which extracts type from "type(scope):"
  minorTypes: ['feat', 'feature'],
  // True defect fixes (→ "🐛 Fixed" changelog bucket).
  // style/refactor/perf/test/chore (without an internal scope) go to "🔧 Changed".
  // docs type commits are routed to Internal (see changelogInternalTypes).
  fixTypes: ['fix', 'bugfix', 'patch'],
  ignoreTypes: ['ci', 'build', 'release'],
  // Scopes routed to the non-consumer "Internal" changelog section (not Fixed/Added/Changed).
  // Breaking changes always stay in BREAKING CHANGES regardless of scope.
  changelogInternalScopes: ['ci', 'build', 'test', 'docs'],
  // Commit types always routed to Internal (Keep a Changelog "Changed" is for
  // consumer-facing functional changes; docs updates are not).
  changelogInternalTypes: ['docs'],
  ignorePatterns: ['chore(release):'], // Full prefix patterns to skip entirely
};

/** What an empty Unreleased section looks like after a release. */
const UNRELEASED_PLACEHOLDER = '## [Unreleased]\n\n### Added\n\n- TBD\n\n';

/**
 * Parse conventional commit message
 */
function parseCommit(commit) {
  // Support optional `!` breaking marker: type(scope)!: description
  const match = commit.match(/^(\w+)(\([^)]+\))?(!)?: (.+)$/);
  if (!match) return null;

  const [, type, scope, breakingMarker, description] = match;
  const desc = description.trim();
  return {
    type: type.toLowerCase(),
    scope: scope ? scope.slice(1, -1) : null,
    description: desc,
    breaking:
      Boolean(breakingMarker) ||
      desc.includes('BREAKING CHANGE') ||
      desc.includes('BREAKING CHANGES'),
  };
}

/**
 * Whether a commit's scope belongs in the non-consumer Internal changelog section.
 */
function isChangelogInternalScope(scope) {
  if (!scope) return false;
  return CONFIG.changelogInternalScopes.includes(scope.toLowerCase());
}

/**
 * Whether a commit's type belongs in the non-consumer Internal changelog section.
 */
function isChangelogInternalType(type) {
  if (!type) return false;
  return CONFIG.changelogInternalTypes.includes(type.toLowerCase());
}

/**
 * Whether a parsed commit (plus raw message) is a breaking change.
 */
function isBreakingCommit(parsed, message) {
  return (
    parsed.breaking ||
    CONFIG.majorKeywords.some((keyword) => message.toLowerCase().includes(keyword.toLowerCase()))
  );
}

/**
 * Post-process a conventional-commit description for changelog readability.
 * Capitalizes the first character; leaves the rest (including trailing PR refs) intact.
 */
function formatChangelogDescription(description) {
  if (!description) return description;
  return description.charAt(0).toUpperCase() + description.slice(1);
}

/**
 * Escape bare emphasis characters so PR titles cannot inject markdown styling.
 * Inline-code spans are left untouched, and an already-escaped marker (odd
 * number of preceding backslashes) is not double-escaped.
 */
function escapeChangelogText(text) {
  let out = '';
  let inCode = false;
  let backslashes = '';
  for (const ch of text) {
    if (ch === '`') {
      inCode = !inCode;
      out += ch;
      backslashes = '';
      continue;
    }
    if (ch === '\\') {
      backslashes += '\\';
      out += ch;
      continue;
    }
    if ((ch === '*' || ch === '_') && !inCode && backslashes.length % 2 === 0) {
      out += '\\';
    }
    out += ch;
    backslashes = '';
  }
  return out;
}

/**
 * Greedy word-wrap a "- …" bullet with a two-space hanging indent, measuring
 * continuation lines including their indent. Must stay byte-identical to the
 * markdown formatter's reflow (same width as defaults.prettier.overrides *.md
 * printWidth in .lintro-config.yaml), otherwise the quality gate and the
 * generator fight over CHANGELOG.md on every release.
 */
const CHANGELOG_WIDTH = 88;
const CHANGELOG_INDENT = '  ';
function wrapBullet(entry) {
  const lines = [];
  let line = entry;
  let indent = 0;
  while (line.length > CHANGELOG_WIDTH) {
    // The indent counts toward the formatter's column budget, so continuation
    // lines are cut at the same absolute column 88 as the first line.
    const cut = line.lastIndexOf(' ', CHANGELOG_WIDTH);
    // An unbreakable token longer than the width: keep it overflowing the
    // same way the formatter does instead of looping forever or emitting a
    // dangling bullet marker.
    if (cut <= indent + 2) break;
    lines.push(line.slice(0, cut));
    line = CHANGELOG_INDENT + line.slice(cut + 1);
    indent = CHANGELOG_INDENT.length;
  }
  lines.push(line);
  return lines.join('\n');
}

/**
 * Render the changelog section for a release of the given commits
 * (`<sha> <subject>` lines). The date defaults to today in UTC.
 */
function generateChangelogEntry(commits, version, releaseDate = new Date().toISOString().split('T')[0]) {
  const features = [];
  const fixes = [];
  const breaking = [];
  const others = [];
  const internal = [];

  for (const commit of commits) {
    // Extract commit message (remove hash prefix)
    const message = commit.replace(/^[a-f0-9]{7,} /, '');
    const parsed = parseCommit(message);
    if (!parsed) continue;

    // Skip ignored commit types based on parsed type
    if (CONFIG.ignoreTypes.includes(parsed.type)) {
      continue;
    }

    // Skip specific full patterns (like "chore(release):")
    if (CONFIG.ignorePatterns.some((pattern) => message.toLowerCase().startsWith(pattern))) {
      continue;
    }

    const entry = wrapBullet(
      `- ${escapeChangelogText(formatChangelogDescription(parsed.description))}`,
    );
    const isBreaking = isBreakingCommit(parsed, message);

    // Breaking changes always appear under BREAKING CHANGES, even for ci/build scopes,
    // so a major bump is never unexplained in the changelog.
    if (isBreaking) {
      breaking.push(entry);
      continue;
    }

    // Route non-consumer scopes/types (e.g. fix(ci): …, docs(site): …) to Internal —
    // not Fixed/Added/Changed. Bump decisions still use these via determineBumpType().
    if (isChangelogInternalScope(parsed.scope) || isChangelogInternalType(parsed.type)) {
      internal.push(entry);
      continue;
    }

    if (CONFIG.minorTypes.includes(parsed.type)) {
      features.push(entry);
    } else if (CONFIG.fixTypes.includes(parsed.type)) {
      fixes.push(entry);
    } else {
      // style, refactor, perf, test, chore → "### 🔧 Changed"
      others.push(entry);
    }
  }

  let changelog = `## [${version}] - ${releaseDate}\n\n`;

  if (breaking.length > 0) {
    changelog += `### ⚠️ BREAKING CHANGES\n\n`;
    changelog += breaking.join('\n') + '\n\n';
  }

  if (features.length > 0) {
    changelog += `### ✨ Added\n\n`;
    changelog += features.join('\n') + '\n\n';
  }

  if (fixes.length > 0) {
    changelog += `### 🐛 Fixed\n\n`;
    changelog += fixes.join('\n') + '\n\n';
  }

  if (others.length > 0) {
    changelog += `### 🔧 Changed\n\n`;
    changelog += others.join('\n') + '\n\n';
  }

  if (internal.length > 0) {
    changelog += `### 🤖 Internal\n\n`;
    changelog += internal.join('\n') + '\n\n';
  }

  return changelog;
}

/**
 * Puts a rendered release section under an emptied Unreleased section.
 * Returns null when the changelog has no "## [Unreleased]" heading.
 */
function insertChangelogEntry(changelogContent, changelogEntry) {
  if (!/## \[Unreleased\]/.test(changelogContent)) return null;
  return changelogContent.replace(
    /## \[Unreleased\][\s\S]*?(?=## \[|$)/,
    `${UNRELEASED_PLACEHOLDER}${changelogEntry}`,
  );
}

export {
  generateChangelogEntry,
  insertChangelogEntry,
  formatChangelogDescription,
  isChangelogInternalScope,
  isChangelogInternalType,
  isBreakingCommit,
  parseCommit,
};
