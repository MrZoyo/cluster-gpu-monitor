#!/usr/bin/env bash
# Run all browser regressions, or pass specific files such as tests/browser_modules.cjs.
# Install the Playwright version from .github/workflows/test.yml. CHROME_BIN optionally
# selects an installed Chrome. The suite uses synthetic data and local frontend assets.
set -euo pipefail
cd "$(dirname "$0")/.."
export PYTHON="${PYTHON:-$PWD/.venv/bin/python}"
unset FRONTEND_ORIGIN SHOT_DIR
if [[ $# -eq 0 ]]; then
    set -- tests/browser_*.cjs
fi
for test_file in "$@"; do
    printf '\nRunning %s\n' "$test_file"
    node "$test_file"
done
