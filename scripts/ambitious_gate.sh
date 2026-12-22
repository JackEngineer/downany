#!/usr/bin/env bash
# One-button acceptance gate for the ambitious-hardening program.
# Exit 0 only when Python core/data/sidecar and desktop tests all pass.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PYTHON_BIN="${DOWNANY_PYTHON:-}"
if [[ -z "$PYTHON_BIN" ]]; then
  if [[ -x "$ROOT/venv/bin/python" ]]; then
    PYTHON_BIN="$ROOT/venv/bin/python"
  else
    PYTHON_BIN="python3"
  fi
fi

echo "== ambitious_gate: pytest (core/data/sidecar) =="
"$PYTHON_BIN" -m pytest tests/core tests/data tests/sidecar -q

echo "== ambitious_gate: desktop npm test =="
if [[ "$(uname -s)" == "MINGW"* || "$(uname -s)" == "MSYS"* || "$(uname -s)" == "CYGWIN"* ]]; then
  npm.cmd --prefix desktop test
else
  npm --prefix desktop test
fi

echo "== ambitious_gate: PASS =="
