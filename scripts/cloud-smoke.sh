#!/usr/bin/env bash
#
# Prove the cloud image works, without a cloud account.
#
#   1. Build deploy/Dockerfile from the repository root.
#   2. Check the final layer: non-root, no shell, under the size budget.
#   3. Check the startup contract: a missing required variable exits 78 with
#      a line that names it.
#   4. Run the image with the documented environment, a named volume and a
#      read-only root, wait for Docker's healthcheck, then register an account
#      and read it back through the session.
#   5. Check that the three cloud templates name one identical image digest.
#
# Any failure exits non-zero. No cloud credentials are used or required.

set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
IMAGE=${IMAGE:-dirgha/control-plane:cloud}
SIZE_BUDGET_MB=${SIZE_BUDGET_MB:-250}
NAME=${NAME:-dirgha-cloud-smoke}
VOLUME=${VOLUME:-dirgha-cloud-smoke-data}
META=$(mktemp)
WORK=$(mktemp -d)
CONTAINER_STARTED=0

cleanup() {
  if [ "$CONTAINER_STARTED" = "1" ]; then
    docker rm -f "$NAME" >/dev/null 2>&1 || true
  fi
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
  rm -rf "$WORK" "$META"
}
trap cleanup EXIT

step() { printf '\n[cloud-smoke] %s\n' "$*"; }
fail() { printf '[cloud-smoke] FAIL: %s\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------- preflight
command -v docker >/dev/null 2>&1 || fail "docker is not on PATH"
command -v curl >/dev/null 2>&1 || fail "curl is not on PATH"
docker info >/dev/null 2>&1 || fail "the Docker daemon is not reachable"

pins=$(grep -cE '^ARG (BUILD|RUNTIME)_IMAGE=.*@sha256:[0-9a-f]{64}$' "$ROOT/deploy/Dockerfile" || true)
[ "$pins" = "2" ] || fail "both base images must be pinned by sha256 digest"
grep -q '^HEALTHCHECK ' "$ROOT/deploy/Dockerfile" || fail "no HEALTHCHECK in deploy/Dockerfile"
grep -q '^VOLUME \["/data"\]' "$ROOT/deploy/Dockerfile" || fail "/data is not declared as a volume"
printf '[cloud-smoke] Dockerfile: 2 digest pins, HEALTHCHECK, /data volume\n'

# ------------------------------------------------------------------- build
step "build $IMAGE from deploy/Dockerfile"
docker build \
  --file "$ROOT/deploy/Dockerfile" \
  --tag "$IMAGE" \
  --metadata-file "$META" \
  "$ROOT"

step "final layer checks"
uid=$(docker run --rm --entrypoint /nodejs/bin/node "$IMAGE" \
  -e 'process.stdout.write(String(process.getuid()))')
[ "$uid" = "65532" ] || fail "expected uid 65532, got $uid"
printf '[cloud-smoke] uid=%s\n' "$uid"

if docker run --rm --entrypoint /bin/sh "$IMAGE" -c true >/dev/null 2>&1; then
  fail "the runtime layer has a shell; it must not"
fi
if docker run --rm --entrypoint /nodejs/bin/npm "$IMAGE" --version >/dev/null 2>&1; then
  fail "the runtime layer has npm; the build toolchain must stay in the build stage"
fi
printf '[cloud-smoke] no shell and no npm in the runtime layer\n'

# `docker save | gzip` is the compressed transport shape an orchestrator pulls.
# It is an upper bound: it also carries tar headers.
compressed_bytes=$(docker save "$IMAGE" | gzip -9 | wc -c | tr -d ' ')
compressed_mb=$((compressed_bytes / 1024 / 1024))
uncompressed_mb=$(( $(docker image inspect --format '{{.Size}}' "$IMAGE") / 1024 / 1024 ))
printf '[cloud-smoke] image size: %s MB compressed, %s MB uncompressed\n' \
  "$compressed_mb" "$uncompressed_mb"
[ "$compressed_mb" -lt "$SIZE_BUDGET_MB" ] ||
  fail "compressed size ${compressed_mb} MB exceeds the ${SIZE_BUDGET_MB} MB budget"

digest=$(sed -n 's/.*"containerimage.digest": *"\(sha256:[0-9a-f]*\)".*/\1/p' "$META" |
  head -n1)
[ -n "$digest" ] || digest=$(docker image inspect --format '{{.Id}}' "$IMAGE")
printf '[cloud-smoke] image digest: %s\n' "$digest"

# --------------------------------------------------------- startup contract
step "a missing DIRGHA_MASTER_KEY must exit 78 and name the variable"
status=0
docker run --rm -e DIRGHA_DB_PATH=/data/dirgha.db "$IMAGE" \
  >"$WORK/refusal.out" 2>"$WORK/refusal.err" || status=$?
[ "$status" = "78" ] || fail "expected exit 78, got $status"
grep -q 'configuration error: DIRGHA_MASTER_KEY:' "$WORK/refusal.err" ||
  fail "stderr does not name DIRGHA_MASTER_KEY: $(cat "$WORK/refusal.err")"
printf '[cloud-smoke] exit 78: %s\n' "$(cat "$WORK/refusal.err")"

# -------------------------------------------------------------- run + probe
step "run with the documented environment"
docker volume create "$VOLUME" >/dev/null
MASTER_KEY=$(docker run --rm --entrypoint /nodejs/bin/node "$IMAGE" \
  -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')
EMAIL="cloud-smoke-$(date +%s)@example.invalid"
PASSWORD="Smoke-Test-Password-9"

docker run -d \
  --name "$NAME" \
  -p 127.0.0.1::4100 \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  -v "$VOLUME:/data" \
  -e HOST=0.0.0.0 \
  -e PORT=4100 \
  -e DIRGHA_DB_PATH=/data/dirgha.db \
  -e DIRGHA_MASTER_KEY="$MASTER_KEY" \
  -e CORS_ORIGIN=https://console.example.com \
  "$IMAGE" >/dev/null
CONTAINER_STARTED=1

step "wait for the image healthcheck"
healthy=0
for _ in $(seq 1 90); do
  state=$(docker inspect --format '{{.State.Status}}' "$NAME" 2>/dev/null || echo missing)
  health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$NAME" 2>/dev/null || echo none)
  if [ "$health" = "healthy" ]; then healthy=1; break; fi
  if [ "$state" = "exited" ] || [ "$state" = "dead" ]; then
    docker logs "$NAME" >&2 || true
    fail "the container stopped before becoming healthy ($state)"
  fi
  sleep 1
done
[ "$healthy" = "1" ] || {
  docker logs "$NAME" >&2 || true
  fail "the container did not become healthy within 90s"
}
printf '[cloud-smoke] healthcheck: healthy\n'

host_port=$(docker port "$NAME" 4100/tcp | head -n1 | sed 's/.*://')
BASE="http://127.0.0.1:$host_port"
printf '[cloud-smoke] published at %s\n' "$BASE"

step "one real request: register, then read the account back"
code=$(curl -sS -o "$WORK/register.json" -w '%{http_code}' \
  -c "$WORK/cookies.txt" \
  -H 'content-type: application/json' \
  -X POST "$BASE/api/v1/auth/register" \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\",\"name\":\"Cloud Smoke\"}")
[ "$code" = "201" ] || {
  cat "$WORK/register.json" >&2 || true
  fail "register returned $code, expected 201"
}

code=$(curl -sS -o "$WORK/me.json" -w '%{http_code}' \
  -b "$WORK/cookies.txt" "$BASE/api/v1/auth/me")
[ "$code" = "200" ] || {
  cat "$WORK/me.json" >&2 || true
  fail "GET /api/v1/auth/me returned $code, expected 200"
}
grep -q "$EMAIL" "$WORK/me.json" || fail "the session did not read back the registered account"
printf '[cloud-smoke] register 201, /auth/me 200, account read back\n'

step "the database landed on the mounted volume, not the image layer"
docker run --rm -v "$VOLUME:/data" --entrypoint /nodejs/bin/node "$IMAGE" \
  -e 'const {readdirSync}=require("node:fs");const f=readdirSync("/data");if(!f.includes("dirgha.db")){console.error(f);process.exit(1)}process.stdout.write(f.join(",")+"\n")'

# ------------------------------------------------------- template contract
step "one image digest in all three cloud templates"
template_ref='ghcr.io/dirgha/control-plane:2.2.10@sha256:REPLACE_WITH_IMAGE_DIGEST'
count=0
for template in \
  "$ROOT/deploy/aws/ecs-task-definition.json" \
  "$ROOT/deploy/azure/container-app.yaml" \
  "$ROOT/deploy/gcp/cloud-run.yaml"; do
  [ "$(grep -c -F "$template_ref" "$template")" = "1" ] || fail "$template does not carry the one image reference"
  [ "$(grep -c '@sha256:' "$template")" = "1" ] || fail "$template must pin exactly one image by digest"
  count=$((count + 1))
done
[ "$count" = "3" ] || fail "expected 3 cloud templates, found $count"
printf '[cloud-smoke] templates: 3 x %s\n' "$template_ref"

printf '\n[cloud-smoke] PASS image=%s digest=%s size=%sMB\n' \
  "$IMAGE" "$digest" "$compressed_mb"
