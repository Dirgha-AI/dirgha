#!/usr/bin/env bash
# Startup probe for `dirgha --version`, Linux counterpart to cli-bench.ps1.
#
# Reports median wall and median CPU (user+sys) over interleaved samples.
# CPU is the honest number on a shared host: wall time is dominated by
# scheduler contention from other agents, and so is bare `node -e ""`.
# The bare-Node control is subtracted to show CLI overhead on its own.
#
# Usage: bench/cli-startup-probe.sh [runs] [cli-path]
set -euo pipefail

RUNS="${1:-9}"
CLI="${2:-bin/dirgha.mjs}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

probe() { # label cmd...
  local label="$1"; shift
  local t w u s
  t=$(/usr/bin/time -f "%e %U %S" "$@" 2>&1 >/dev/null | tail -1)
  read -r w u s <<<"$t"
  printf '%s\t%s\t%s\t%s\n' "$label" "$w" "$u" "$s" >>"$TMP/raw"
}

for _ in $(seq "$RUNS"); do
  probe bareNode node -e ""
  probe version node "$CLI" --version
done

median() { sort -n | awk '{v[NR]=$1} END{if(NR==0){print "NA";exit} print (NR%2? v[(NR+1)/2] : (v[NR/2]+v[NR/2+1])/2)}'; }

echo "host: $(uname -srm)  cpu:$(nproc)  load:$(cut -d' ' -f1-3 /proc/loadavg)"
echo "node: $(node -v)  runs: $RUNS  cli: $CLI"
echo
printf '%-10s %10s %10s %12s\n' workload wallMedS cpuMedS overheadCpuS
base=$(awk -F'\t' '$1=="bareNode"{print $3+$4}' "$TMP/raw" | median)
for w in bareNode version; do
  wall=$(awk -F'\t' -v w="$w" '$1==w{print $2}' "$TMP/raw" | median)
  cpu=$(awk -F'\t' -v w="$w" '$1==w{print $3+$4}' "$TMP/raw" | median)
  printf '%-10s %10.3f %10.3f %12.3f\n' "$w" "$wall" "$cpu" \
    "$(awk -v c="$cpu" -v b="$base" 'BEGIN{print c-b}')"
done
echo
echo "raw samples (label wall user sys):"
sort "$TMP/raw" | awk -F'\t' '{printf "%-9s %6s %6s %6s\n", $1, $2, $3, $4}'

echo
echo "Note: wall time is not certifiable on a loaded host -- compare against"
echo "bareNode, or re-run on a quiet host / use CPU time only."
