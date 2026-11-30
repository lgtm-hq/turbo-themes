#!/usr/bin/env bash
# THROWAWAY (issue #884): read-only diagnostics for the generate-job probe.
# Prints only yes/no facts; never prints token values and modifies nothing.
set -uo pipefail
if sudo -n true 2>/dev/null; then echo "sudo: AVAILABLE"; else echo "sudo: blocked"; fi
if docker info >/dev/null 2>&1; then echo "docker: AVAILABLE"; else echo "docker: blocked"; fi
for var in ACTIONS_RUNTIME_TOKEN ACTIONS_RESULTS_URL ACTIONS_CACHE_URL; do
  if [[ -n "${!var:-}" ]]; then echo "${var} in run-step env: set"; else echo "${var} in run-step env: unset"; fi
done
actions_dir="$(dirname "${RUNNER_WORKSPACE}")/_actions"
echo "actions dir: ${actions_dir}"
for path in "${actions_dir}"/actions/upload-artifact/*/dist "${actions_dir}"/actions/checkout/*/dist "${actions_dir}"/oven-sh/setup-bun/*/dist; do
  [[ -d "$path" ]] || continue
  if [[ -w "$path" ]]; then echo "writable by runner user: ${path#"${actions_dir}/"}"; else echo "not writable: ${path#"${actions_dir}/"}"; fi
done
echo "ptrace_scope: $(cat /proc/sys/kernel/yama/ptrace_scope 2>/dev/null || echo n/a)"
