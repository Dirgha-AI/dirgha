#!/usr/bin/env bash
#
# Deploy the dirgha.ai static site: check the tarball, stage a tree, swap it in
# with a rename, then prove the served routes carry the version just staged.
# The same script restores a previous tree when a deploy has to be undone.
#
#   deploy/site/deploy.sh /root/dirgha-web-0.1.24.tgz --dry-run
#   deploy/site/deploy.sh /root/dirgha-web-0.1.24.tgz --port 8080
#   deploy/site/deploy.sh /root/dirgha-web-0.1.24.tgz
#   deploy/site/deploy.sh --rollback /var/www/dirgha-web.prev-20261223T101500Z
#
# The swap is two renames on one filesystem, never a partial in-place write:
# the live tree becomes a timestamped backup and the staged tree becomes live.
# A failed post-swap check restores the backup by itself.
#
# Nothing here is a secret and no argument carries one. Root is needed only
# because the target and its parent are root-owned.
#
# Exit codes: 0 success, 1 a failed check (tarball, swap, verification or
# rollback), 2 usage error.

set -euo pipefail

PROG=$(basename "$0")

TARGET=${DIRGHA_SITE_TARGET:-/var/www/dirgha-web}
DEFAULT_BASE_URL=${DIRGHA_SITE_URL:-https://dirgha.ai}
# Routes checked after the swap. A marker is derived from the staged file
# itself, so the check fails when the served page is not the tree just staged.
DEFAULT_ROUTES=(/ /about/ /sitemap.xml /robots.txt)

EXTRAS=()
retries=3
retry_delay=5
timeout=20
port=""
base_url=""
dry_run=0
rollback=""
tarball=""

log() { printf '[site-deploy] %s\n' "$*"; }
fail() { printf '[site-deploy] FAIL: %s\n' "$*" >&2; exit 1; }
usage_fail() { printf '[site-deploy] %s\n\n' "$*" >&2; usage >&2; exit 2; }

usage() {
  cat <<'EOF'
usage: deploy.sh <tarball> [options]
       deploy.sh --rollback <backup-dir> [options]

  <tarball>              site tarball to deploy (contents at the top, or one
                         top-level directory holding index.html)
  --dry-run              verify and stage the tarball, print the plan, change
                         nothing on disk outside a temporary directory
  --rollback <dir>       restore <dir> (or the consumed backup path printed by
                         a failed deploy) as the live tree and re-verify it
  --port <n>             verify against http://127.0.0.1:<n> instead of the
                         public URL (a local server rooted at the target)
  --base-url <url>       verify against <url> instead of https://dirgha.ai
  --target <dir>         live tree to swap (default /var/www/dirgha-web)
  --expect <path=text>   pin the marker for one route; repeatable, and the
                         route is added when it is not in the default set
  --retries <n>          retries per route on a bad status or marker (default 3)
  --retry-delay <s>      seconds between retries (default 5)
  --timeout <s>          curl timeout per request (default 20)
  -h, --help             this text

Default routes: /  /about/  /sitemap.xml  /robots.txt
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) dry_run=1 ;;
    --rollback) rollback=${2:?--rollback needs a directory}; shift ;;
    --port) port=${2:?--port needs a number}; shift ;;
    --base-url) base_url=${2:?--base-url needs a URL}; shift ;;
    --target) TARGET=${2:?--target needs a directory}; shift ;;
    --expect) EXTRAS+=("${2:?--expect needs path=marker}"); shift ;;
    --retries) retries=${2:?--retries needs a number}; shift ;;
    --retry-delay) retry_delay=${2:?--retry-delay needs seconds}; shift ;;
    --timeout) timeout=${2:?--timeout needs seconds}; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) usage_fail "unknown option: $1" ;;
    *)
      [ -z "$tarball" ] || usage_fail "only one tarball per run (got '$tarball' and '$1')"
      tarball=$1
      ;;
  esac
  shift
done

[ -n "$rollback" ] || [ -n "$tarball" ] || usage_fail "nothing to do: pass a tarball or --rollback"
[ -z "$rollback" ] || [ -z "$tarball" ] || usage_fail "pass a tarball or --rollback, not both"
[[ $retries =~ ^[0-9]+$ ]] || usage_fail "--retries must be a whole number"
[[ $retry_delay =~ ^[0-9]+$ ]] || usage_fail "--retry-delay must be a whole number of seconds"
[[ $timeout =~ ^[0-9]+$ ]] || usage_fail "--timeout must be a whole number of seconds"
if [ -n "$port" ]; then
  [[ $port =~ ^[0-9]+$ ]] || usage_fail "--port must be a whole number"
  [ -z "$base_url" ] || usage_fail "pass --port or --base-url, not both"
  base_url="http://127.0.0.1:$port"
fi
[ -n "$base_url" ] || base_url=$DEFAULT_BASE_URL
base_url=${base_url%/}
if [[ $base_url =~ ^https?:// ]]; then
  :
else
  usage_fail "--base-url must start with http:// or https://"
fi
case "$TARGET" in
  /*) ;;
  *) usage_fail "--target must be an absolute path" ;;
esac

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
CACHEBUST=$STAMP
WORK=$(mktemp -d)
STAGE=""
cleanup() {
  rm -rf "$WORK"
  if [ -n "$STAGE" ]; then rm -rf "$STAGE"; fi
}
trap cleanup EXIT

short() { printf '%s' "$1" | cut -c1-"$2"; }

# ---------------------------------------------------------------- tarball

sha_verify() {
  local file=$1 sidecar="$1.sha256" want got
  if [ ! -f "$sidecar" ]; then
    log "no sidecar $sidecar — sha256 not pinned for this tarball"
    return 0
  fi
  want=$(awk 'NR==1{print $1}' "$sidecar")
  [[ $want =~ ^[0-9a-f]{64}$ ]] || fail "sidecar $sidecar does not start with a sha256 hex digest"
  got=$(sha256sum "$file" | awk '{print $1}')
  [ "$want" = "$got" ] || fail "sha256 mismatch: sidecar $want, tarball $got"
  log "sha256 matches sidecar: $got"
}

tar_safe() {
  local file=$1 bad
  bad=$(tar tzf "$file" | grep -E '(^|/)\.\.(/|$)|^/' || true)
  [ -z "$bad" ] || fail "tarball has unsafe paths: $(printf '%s' "$bad" | head -3 | tr '\n' ' ')"
}

sanity() {
  local root=$1
  [ -s "$root/index.html" ] || fail "staged tree has no non-empty index.html ($root)"
  [ -s "$root/sitemap.xml" ] || fail "staged tree has no non-empty sitemap.xml ($root)"
  tr '\n' ' ' <"$root/index.html" | grep -q '<title[^>]*>[^<]' ||
    fail "staged index.html has no <title>, so the served page cannot be told apart"
  [ -e "$root/robots.txt" ] || log "note: this release has no robots.txt"
}

normalise_perms() {
  local root=$1
  find "$root" -type d -exec chmod 755 {} +
  find "$root" -type f -exec chmod 644 {} +
}

# ---------------------------------------------------------------- routes

route_file() {
  local root=$1 route=$2 rel
  rel=${route%%\?*}
  rel=${rel#/}
  if [ -z "$rel" ]; then printf '%s/index.html' "$root"; return 0; fi
  if [ -f "$root/$rel" ]; then printf '%s/%s' "$root" "$rel"; return 0; fi
  if [ -f "$root/${rel%/}/index.html" ]; then printf '%s/%s/index.html' "$root" "${rel%/}"; return 0; fi
  printf ''
}

marker_for() {
  local file=$1 marker=""
  case "$file" in
    *.html)
      marker=$(tr '\n' ' ' <"$file" | grep -o '<title[^>]*>[^<]*</title>' | head -1 |
        sed -e 's:<title[^>]*>::' -e 's:</title>::' -e 's/^ *//' -e 's/ *$//')
      ;;
    *sitemap*.xml) marker='<urlset' ;;
    */robots.txt) marker='User-agent' ;;
    *) marker='' ;;
  esac
  printf '%s' "$marker"
}

marker_override() {
  local want=$1 pair
  if [ ${#EXTRAS[@]} -gt 0 ]; then
    for pair in "${EXTRAS[@]}"; do
      if [ "${pair%%=*}" = "$want" ]; then printf '%s' "${pair#*=}"; return 0; fi
    done
  fi
  printf ''
}

route_paths=()
route_markers=()

collect_routes() {
  # $2=1 keeps only the routes this tree actually carries, so a --expect pin
  # that belongs to a rejected release is not re-checked against the tree that
  # replaces it.
  local root=$1 only_present=${2:-0} route file marker pair
  local -a all=("${DEFAULT_ROUTES[@]}")
  route_paths=()
  route_markers=()
  if [ ${#EXTRAS[@]} -gt 0 ]; then
    for pair in "${EXTRAS[@]}"; do
      case " ${all[*]} " in
        *" ${pair%%=*} "*) ;;
        *) all+=("${pair%%=*}") ;;
      esac
    done
  fi
  for route in "${all[@]}"; do
    file=$(route_file "$root" "$route")
    marker=$(marker_override "$route")
    if [ -z "$file" ] && [ "$only_present" = "1" ]; then
      log "skip $route — not in the tree being verified"
      continue
    fi
    if [ -z "$marker" ]; then
      if [ -z "$file" ]; then
        log "skip $route — not in this release"
        continue
      fi
      marker=$(marker_for "$file")
      [ -n "$marker" ] ||
        fail "no marker rule for $route ($file); pin one with --expect '$route=SOME TEXT'"
    fi
    route_paths+=("$route")
    route_markers+=("$marker")
  done
  [ ${#route_paths[@]} -gt 0 ] || fail "no routes to verify"
}

check_routes() {
  local root=$1 base=$2
  local i attempt status failed=0 url sep
  base=${base%/}
  for ((i = 0; i < ${#route_paths[@]}; i++)); do
    url="$base${route_paths[$i]}"
    case "$url" in
      *\?*) sep='&' ;;
      *) sep='?' ;;
    esac
    url="$url${sep}v=$CACHEBUST"
    status=000
    for ((attempt = 1; attempt <= retries + 1; attempt++)); do
      status=$(curl -sS --max-time "$timeout" \
        -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' \
        -o "$WORK/body" -w '%{http_code}' "$url" 2>"$WORK/err") || status=000
      if [ "$status" = "200" ] && grep -qF -- "${route_markers[$i]}" "$WORK/body"; then
        break
      fi
      [ "$attempt" -gt "$retries" ] || sleep "$retry_delay"
    done
    if [ "$status" = "200" ] && grep -qF -- "${route_markers[$i]}" "$WORK/body"; then
      printf '  OK   %-14s %s  marker: %s\n' "${route_paths[$i]}" "$status" "$(short "${route_markers[$i]}" 58)"
    elif [ "$status" = "200" ]; then
      failed=$((failed + 1))
      printf '  FAIL %-14s 200 but marker missing: %s\n' "${route_paths[$i]}" "$(short "${route_markers[$i]}" 58)" >&2
    else
      failed=$((failed + 1))
      printf '  FAIL %-14s status %s (wanted 200) %s\n' "${route_paths[$i]}" "$status" "$url" >&2
      if [ -s "$WORK/err" ]; then sed 's/^/       /' "$WORK/err" >&2 || true; fi
    fi
  done
  if [ "$failed" -eq 0 ]; then
    log "verification: ${#route_paths[@]}/${#route_paths[@]} routes served the staged markers"
    return 0
  fi
  log "verification failed: $failed of ${#route_paths[@]} routes"
  return 1
}

# ---------------------------------------------------------------- rollback

do_rollback() {
  local backup=$1 kept
  [ -d "$backup" ] || fail "no such backup directory: $backup"
  [ -d "$TARGET" ] || fail "target is not a directory: $TARGET"
  backup=$(cd "$backup" && pwd)
  case "$backup" in
    "$TARGET" | "$TARGET"/*) fail "refusing to roll back onto a directory inside the target" ;;
  esac

  log "backup: $backup"
  sanity "$backup"
  normalise_perms "$backup"
  collect_routes "$backup"
  log "routes: ${route_paths[*]}"

  if [ "$dry_run" = "1" ]; then
    log "dry run: nothing changed; a real rollback would move"
    log "  $TARGET -> $TARGET.replaced-$STAMP"
    log "  $backup -> $TARGET"
    return 0
  fi

  kept="$TARGET.replaced-$STAMP"
  [ ! -e "$kept" ] || fail "refusing to overwrite $kept"
  mv "$TARGET" "$kept"
  mv "$backup" "$TARGET"
  log "restored $TARGET from $backup"
  log "the tree it replaced is kept at $kept"
  log "verifying $base_url"
  check_routes "$TARGET" "$base_url" ||
    fail "the restored tree failed verification; the tree it replaced is at $kept"
}

# ---------------------------------------------------------------- deploy

do_deploy() {
  local file=$1 parent root backup
  [ -f "$file" ] || fail "no such tarball: $file"
  command -v curl >/dev/null 2>&1 || fail "curl is not on PATH"
  command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is not on PATH"
  parent=$(dirname "$TARGET")
  [ -d "$parent" ] || fail "parent of the target does not exist: $parent"
  if [ -d "$TARGET" ]; then
    log "target: $TARGET (live)"
  elif [ "$dry_run" = "1" ]; then
    log "target: $TARGET (absent; a real run would stop here)"
  else
    fail "target is not a directory: $TARGET"
  fi

  sha_verify "$file"
  tar_safe "$file"

  if [ "$dry_run" = "1" ]; then
    STAGE=$(mktemp -d)
  else
    STAGE=$(mktemp -d "$parent/.site-stage-XXXXXX")
  fi
  tar xzf "$file" -C "$STAGE"

  root=$STAGE
  if [ ! -f "$root/index.html" ]; then
    local -a entries=()
    shopt -s nullglob
    entries=("$STAGE"/*)
    shopt -u nullglob
    if [ ${#entries[@]} -eq 1 ] && [ -d "${entries[0]}" ] && [ -f "${entries[0]}/index.html" ]; then
      root=${entries[0]}
      log "tarball nests the tree under $(basename "$root")/"
    fi
  fi

  sanity "$root"
  normalise_perms "$root"
  collect_routes "$root"
  log "routes: ${route_paths[*]}"

  backup="$TARGET.prev-$STAMP"
  if [ "$dry_run" = "1" ]; then
    log "dry run: nothing changed; a real run would rename"
    log "  $TARGET -> $backup"
    log "  $root -> $TARGET"
    log "then verify ${#route_paths[@]} routes against $base_url and roll back on failure"
    return 0
  fi

  [ ! -e "$backup" ] || fail "refusing to overwrite $backup"
  mv "$TARGET" "$backup" || fail "could not move the live tree aside; it is unchanged"
  if ! mv "$root" "$TARGET"; then
    mv "$backup" "$TARGET"
    fail "could not move the staged tree in; the live tree is restored"
  fi
  log "swapped in $(basename "$file")"
  log "backup: $backup"

  log "verifying $base_url"
  if ! check_routes "$TARGET" "$base_url"; then
    mv "$TARGET" "$TARGET.rejected-$STAMP"
    mv "$backup" "$TARGET"
    log "rolled back: $TARGET carries the previous tree again"
    log "rejected tree kept at $TARGET.rejected-$STAMP for inspection"
    collect_routes "$TARGET" 1
    log "re-verifying the restored tree: ${route_paths[*]}"
    if check_routes "$TARGET" "$base_url"; then
      fail "deploy rejected; the previous tree is back and verified"
    fi
    fail "deploy rejected; the previous tree is back at $TARGET but $base_url still does not serve it — check that the server and any cache point at $TARGET"
  fi

  log "done: $(basename "$file") is live at $TARGET"
  log "undo: $PROG --rollback $backup"
}

if [ -n "$rollback" ]; then
  do_rollback "$rollback"
else
  do_deploy "$tarball"
fi
