#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Purpose: Run tests with coverage for local development
#
# Usage: run-tests.sh [OPTIONS]
#
# Options:
#   --watch         Run tests in watch mode
#   --no-coverage   Skip coverage reporting
#   --help, -h      Show this help message

set -e

# Source shared utilities
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SCRIPT_DIR/../utils/utils.sh" ]; then
  source "$SCRIPT_DIR/../utils/utils.sh"
fi

# Show help if requested
if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
  echo "Usage: $0 [OPTIONS]"
  echo ""
  echo "Run tests with coverage for local development"
  echo ""
  echo "Options:"
  echo "  --watch         Run tests in watch mode"
  echo "  --no-coverage   Skip coverage reporting"
  echo "  --help, -h      Show this help message"
  echo ""
  exit 0
fi

# Parse options
WATCH_MODE=false
SKIP_COVERAGE=false

for arg in "$@"; do
  case "$arg" in
  --watch)
    WATCH_MODE=true
    ;;
  --no-coverage)
    SKIP_COVERAGE=true
    ;;
  *)
    log_error "Unknown option: $arg"
    exit 1
    ;;
  esac
done

log_info "🧪 Running tests..."

# Change to project root
cd "$(git rev-parse --show-toplevel 2>/dev/null || echo ".")"

# Detect package manager (prefer bun, fall back to npm)
if command_exists bun; then
  PKG_RUN="bun run"
elif command_exists npm; then
  PKG_RUN="npm run"
else
  die "No package manager found! Install bun (https://bun.sh) or npm"
fi

# Run tests
if [ "$WATCH_MODE" = true ]; then
  log_info "Running tests in watch mode..."
  $PKG_RUN test -- --watch
elif [ "$SKIP_COVERAGE" = true ]; then
  log_info "Running tests without coverage..."
  $PKG_RUN test -- --run
else
  log_info "Running tests with coverage..."
  # Vitest prints the coverage table and enforces the thresholds in
  # vitest.config.ts; a miss fails it, and set -e stops here.
  $PKG_RUN test
  log_success "✅ Tests completed!"
  log_info "📁 View detailed HTML report: open coverage/index.html"
fi
