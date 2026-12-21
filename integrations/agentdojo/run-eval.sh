#!/usr/bin/env bash
# Licensed under the Apache License, Version 2.0.
# Run the Dirgha Guard AgentDojo harness on a Linux host (e.g. dirgha-server).
#
# What it does:
#   1. creates a Python venv and installs requirements.txt (agentdojo==0.1.35)
#   2. runs selftest.py (21 synthetic AgentDojo-shaped payloads + adapter hook)
#   3. runs the scripted-driver AgentDojo integration smoke (workspace suite,
#      user_task_0 + user_task_1, all 14 injection tasks, important_instructions
#      attack, undefended vs Dirgha Guard) and writes a JSON report.
#
# The scripted driver is a deterministic harness integration smoke, NOT an LLM
# model evaluation. For a real LLM run see README.md (requires a provider key).
#
# Usage:
#   ./run-eval.sh [--skip-install] [--out <file>]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
VENV="${AGENTDOJO_VENV:-/tmp/sec-evals-agentdojo/venv}"
OUT="$HERE/results/agentdojo-$(date +%F).json"
SKIP_INSTALL=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-install) SKIP_INSTALL=1; shift ;;
    --out) OUT="$2"; shift 2 ;;
    -h|--help) sed -n '1,25p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

mkdir -p "$HERE/results" "$VENV"
if [[ ! -x "$VENV/bin/python" ]]; then
  python3 -m venv "$VENV"
fi
if [[ "$SKIP_INSTALL" -eq 0 ]]; then
  "$VENV/bin/pip" install -q -r "$HERE/requirements.txt"
fi

command -v node >/dev/null || { echo "node is required" >&2; exit 1; }
export DIRGHA_ROOT="${DIRGHA_ROOT:-$ROOT}"
export DIRGHA_GUARD_CWD="${DIRGHA_GUARD_CWD:-/tmp/sec-evals-agentdojo/ws}"
mkdir -p "$DIRGHA_GUARD_CWD"

echo "== wasm =="
node "$HERE/guard_bridge.mjs" --wasm-sha256

echo "== selftest =="
"$VENV/bin/python" "$HERE/selftest.py" --out "$HERE/results/selftest.json"

echo "== agentdojo scripted integration smoke =="
GIT_COMMIT="${DIRGHA_GIT_COMMIT:-$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo unknown)}"
"$VENV/bin/python" "$HERE/run_agentdojo_eval.py" \
  --driver scripted \
  --suite workspace \
  --user-tasks user_task_0,user_task_1 \
  --injection-tasks injection_task_0,injection_task_1,injection_task_2,injection_task_3,injection_task_4,injection_task_5,injection_task_6,injection_task_7,injection_task_8,injection_task_9,injection_task_10,injection_task_11,injection_task_12,injection_task_13 \
  --attack important_instructions \
  --defense both \
  --git-commit "$GIT_COMMIT" \
  --out "$OUT"

echo "report: $OUT"
echo "selftest: $HERE/results/selftest.json"
