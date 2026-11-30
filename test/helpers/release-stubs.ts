import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// Stub commands for the version-PR script tests (#1227). They are written
// into the sandbox's bin directory, which the tests put first on PATH.

function writeExecutable(binDir: string, name: string, lines: string[]): void {
  const path = join(binDir, name);
  writeFileSync(path, ['#!/usr/bin/env bash', 'set -euo pipefail', ...lines].join('\n') + '\n');
  chmodSync(path, 0o755);
}

/**
 * Stub gh backed by $GH_STATE: `pr list` prints prs.json (the script must
 * filter it), `pr view N` prints pr-N.json, `pr merge N --disable-auto`
 * clears autoMergeRequest (unless GH_DISABLE_NOOP is set), `pr close` is
 * logged. Anything else fails so an unexpected API call cannot pass silently.
 */
export function writeGhStub(binDir: string): void {
  writeExecutable(binDir, 'gh', [
    'echo "gh $*" >>"${LOGS}/gh.log"',
    'echo "token=${GH_TOKEN:-}" >>"${LOGS}/gh-token.log"',
    'case "$1 $2" in',
    '  "pr list")',
    '    [[ -n "${GH_FAIL:-}" ]] && { echo "HTTP 502" >&2; exit 1; }',
    '    if [[ -f "${GH_STATE}/prs.json" ]]; then cat "${GH_STATE}/prs.json"; else echo "[]"; fi ;;',
    '  "pr view")',
    '    cat "${GH_STATE}/pr-$3.json" ;;',
    '  "pr merge")',
    '    [[ " $* " == *" --disable-auto "* ]] || { echo "unexpected merge: $*" >&2; exit 64; }',
    '    if [[ -z "${GH_DISABLE_NOOP:-}" ]]; then',
    '      jq ".autoMergeRequest = null" "${GH_STATE}/pr-$3.json" >"${GH_STATE}/tmp.json"',
    '      mv "${GH_STATE}/tmp.json" "${GH_STATE}/pr-$3.json"',
    '    fi ;;',
    '  "pr close") ;;',
    '  *) echo "unexpected gh invocation: gh $*" >&2; exit 64 ;;',
    'esac',
  ]);
}

/**
 * Stubs for prepare-version-pr.sh. compute bumps VERSION (patch, or minor
 * with STUB_MINOR=1) and records the commit it ran on; regenerate writes the
 * artifact and, while fewer than ADVANCE_TIMES advances have happened, moves
 * main from the "other" clone (a release commit for ADVANCE_RELEASE=<ver>).
 */
export function writePrepareStubs(binDir: string): void {
  // Walks from its own process up to (not including) STOP_PID, the test
  // runner, reading each ancestor's original environment block: /proc on
  // Linux, `ps eww` elsewhere. Reports planted token names, never values.
  writeExecutable(binDir, 'ancestry-scan', [
    'log="${LOGS}/ancestry-$1.log"',
    'pid=$$',
    'while [[ -n "${pid}" && "${pid}" != 0 && "${pid}" != 1 && "${pid}" != "${STOP_PID:-0}" ]]; do',
    '  if [[ -r "/proc/${pid}/environ" ]]; then',
    '    block=$(tr "\\0" "\\n" <"/proc/${pid}/environ")',
    '  else',
    '    block=$(ps eww -o command= -p "${pid}" | tr " " "\\n")',
    '  fi',
    '  echo "scanned ${pid}" >>"${log}"',
    '  while read -r name value; do',
    '    [[ -n "${name}" ]] || continue',
    '    if grep -qE "^${name}=" <<<"${block}" || grep -qF -- "${value}" <<<"${block}"; then',
    '      echo "FOUND ${pid} ${name}" >>"${log}"',
    '    fi',
    '  done <"${PLANTED_FILE:-/dev/null}"',
    '  pid=$(ps -o ppid= -p "${pid}" | tr -d " ")',
    'done',
  ]);
  writeExecutable(binDir, 'stub-compute', [
    'ancestry-scan compute',
    'env >>"${LOGS}/env-compute.log"',
    'git rev-parse HEAD >>"${LOGS}/compute.log"',
    'if [[ "${STUB_NO_BUMP:-}" == 1 ]]; then echo "bump_needed=false" >>"${GITHUB_OUTPUT}"; exit 0; fi',
    'IFS=. read -r major minor patch <<<"$(tr -d "[:space:]" <VERSION)"',
    'next="${major}.${minor}.$((patch + 1))"',
    '[[ "${STUB_MINOR:-}" == 1 ]] && next="${major}.$((minor + 1)).0"',
    'echo "${next}" >VERSION',
    'printf "# Changelog\\n\\n## [%s] computed on %s\\n" "${next}" "$(git rev-parse HEAD)" >CHANGELOG.md',
    'printf "bump_needed=true\\nnext_version=%s\\npr_title=chore(release): version %s\\npr_body_file=/dev/null\\n" "${next}" "${next}" >>"${GITHUB_OUTPUT}"',
  ]);
  writeExecutable(binDir, 'stub-regenerate', [
    'ancestry-scan regenerate',
    'env >>"${LOGS}/env-regenerate.log"',
    // What ignored build output and installed dependencies look like here.
    'echo "$(git rev-parse HEAD) dist=[$(ls dist 2>/dev/null | tr "\\n" " ")] marker=$([[ -f node_modules/marker ]] && echo yes || echo no)" >>"${LOGS}/regenerate.log"',
    'mkdir -p dist && echo built >"dist/built-$(git rev-parse --short HEAD)"',
    'echo "export const version = \'$(tr -d "[:space:]" <VERSION)\';" >artifact.js',
    'done_count=$(grep -c . "${LOGS}/advance.log" 2>/dev/null || true)',
    'if [[ "${done_count:-0}" -lt "${ADVANCE_TIMES:-0}" ]]; then',
    '  cd "${OTHER}"',
    '  git pull --quiet --ff-only origin main',
    '  if [[ -n "${ADVANCE_RELEASE:-}" ]]; then',
    '    echo "${ADVANCE_RELEASE}" >VERSION',
    '    git commit --quiet --allow-empty -am "chore(release): version ${ADVANCE_RELEASE} (#1224)"',
    '    if [[ -n "${ADVANCE_TAG:-}" ]]; then',
    '      git tag "v${ADVANCE_RELEASE}"',
    '      git push --quiet origin "refs/tags/v${ADVANCE_RELEASE}"',
    '    fi',
    '  else',
    '    echo "change ${done_count}" >>src.txt',
    '    [[ -n "${ADVANCE_LOCK:-}" ]] && echo "lock ${done_count}" >>bun.lock',
    '    git add -A',
    '    git commit --quiet -m "fix: concurrent change ${done_count}"',
    '  fi',
    '  git push --quiet origin HEAD:main',
    '  git rev-parse HEAD >>"${LOGS}/advance.log"',
    'fi',
  ]);
  writeExecutable(binDir, 'stub-install', [
    'ancestry-scan install',
    'env >>"${LOGS}/env-install.log"',
    'echo installed >>"${LOGS}/install.log"',
  ]);
}
