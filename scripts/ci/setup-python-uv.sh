#!/usr/bin/env bash
# Setup Python environment using uv and sync dependencies
# Usage: setup-python-uv.sh

set -euo pipefail

PYTHON_VERSION="${1:-3.13}"

# uv downloads Python from the Astral mirror (releases.astral.sh) by default.
# Most CI jobs block that host, and a blocked attempt that times out stalls
# setup (#1506). Point uv at the upstream GitHub releases, which every job
# already allows. A caller that sets the variable itself keeps its value.
export UV_PYTHON_INSTALL_MIRROR="${UV_PYTHON_INSTALL_MIRROR:-https://github.com/astral-sh/python-build-standalone/releases/download}"

echo "Setting up Python $PYTHON_VERSION via uv..."
uv python install "$PYTHON_VERSION"
echo "UV_PYTHON=$PYTHON_VERSION" >>"$GITHUB_ENV"

echo "Syncing Python dependencies with uv..."
uv sync

echo "✅ Python environment setup completed successfully"
