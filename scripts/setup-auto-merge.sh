#!/usr/bin/env bash
# setup-auto-merge.sh — idempotent repo setup for the autonomous merge rail.
#
# Usage: scripts/setup-auto-merge.sh <owner/repo> [--branch main]
#
# Applies: auto-merge + squash-only repo settings, the pipeline labels, and
# branch protection required checks = the ci-fast jobs + review-guard (keeping
# linear history and enforce_admins=false so the Captain can merge
# founder-gate PRs after review). Safe to re-run.
#
# Requires a token with admin rights on the repo (classic `repo` scope works).
set -euo pipefail

REPO="${1:-}"
BRANCH="main"
shift || true
while [ $# -gt 0 ]; do
  case "$1" in
    --branch) BRANCH="${2:-main}"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
if [ -z "$REPO" ]; then
  echo "usage: scripts/setup-auto-merge.sh <owner/repo> [--branch main]" >&2
  exit 2
fi

echo "== $REPO: repo settings =="
gh api -X PATCH "repos/$REPO" \
  -F allow_auto_merge=true \
  -F allow_squash_merge=true \
  -F allow_merge_commit=false \
  -F allow_rebase_merge=false \
  -F delete_branch_on_merge=true > /dev/null
echo "  allow_auto_merge=true allow_squash_merge=true allow_merge_commit=false allow_rebase_merge=false delete_branch_on_merge=true"

echo "== $REPO: labels =="
ensure_label() {
  local name="$1" color="$2" description="$3"
  if gh api "repos/$REPO/labels/$name" > /dev/null 2>&1; then
    gh api -X PATCH "repos/$REPO/labels/$name" -f color="$color" -f description="$description" > /dev/null
  else
    gh api -X POST "repos/$REPO/labels" -f name="$name" -f color="$color" -f description="$description" > /dev/null
  fi
  echo "  label $name"
}
ensure_label "auto-merge" "0e8a16" "Eligible for the autonomous auto-merge rail"
ensure_label "founder-gate" "b60205" "Requires Salik's explicit approval; never auto-merged"
ensure_label "needs-human" "d93f0b" "Automated loop stopped; a human decision is required"
ensure_label "risk:low" "0e8a16" "Low risk (auto-merge eligible)"
ensure_label "risk:medium" "fbca04" "Medium risk"
ensure_label "risk:high" "b60205" "High risk (founder-gate)"
ensure_label "review:approved" "0e8a16" "Independent review approved"
ensure_label "post-merge-regression" "d93f0b" "Post-merge heavy verification regression"
ensure_label "post-merge-verification-incomplete" "d93f0b" "Post-merge verification requires an exact-SHA rerun"
ensure_label "exact-sha-rerun" "fbca04" "Use the recorded commit SHA; later results do not substitute"
ensure_label "p0" "b60205" "P0 priority"

echo "== $REPO: branch protection ($BRANCH) =="
CONTEXTS_JSON='["lint","typecheck","unit","drift","secret-scan","review-guard"]'
REQUIRED_BODY=$(printf '{"strict":false,"contexts":%s}' "$CONTEXTS_JSON")
if gh api -X PATCH "repos/$REPO/branches/$BRANCH/protection/required_status_checks" --input - > /dev/null 2>&1 <<< "$REQUIRED_BODY"; then
  echo "  required checks updated: lint, typecheck, unit, drift, secret-scan, review-guard"
else
  echo "  no existing protection; creating it"
  gh api -X PUT "repos/$REPO/branches/$BRANCH/protection" --input - > /dev/null <<JSON
{
  "required_status_checks": {"strict": false, "contexts": $CONTEXTS_JSON},
  "enforce_admins": false,
  "required_pull_request_reviews": null,
  "restrictions": null,
  "required_linear_history": true,
  "allow_force_pushes": false,
  "allow_deletions": false
}
JSON
  echo "  protection created with required checks: lint, typecheck, unit, drift, secret-scan, review-guard"
fi
gh api -X PATCH "repos/$REPO/branches/$BRANCH/protection" --input - > /dev/null <<'JSON'
{"required_linear_history": true, "enforce_admins": false, "allow_force_pushes": false, "allow_deletions": false}
JSON
echo "  required_linear_history=true enforce_admins=false allow_force_pushes=false allow_deletions=false"
echo "== $REPO: done =="
