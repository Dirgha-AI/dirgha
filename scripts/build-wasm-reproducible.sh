#!/usr/bin/env bash
# Reproducible build for extensions/firefox-mv3/lokahi_gate.wasm.
#
# Two things stopped the release workflow and a clean local build from
# producing the same bytes:
#
#   1. the toolchain floated (`stable` in the workflow), so a release built
#      with a different rustc than the next one;
#   2. panic-location strings embedded the absolute cargo registry path of the
#      machine that compiled a dependency (`/root/.cargo/...` locally,
#      `/home/runner/.cargo/...` in CI), which changes both the data segment
#      and the addresses encoded in the code segment.
#
# This script pins the toolchain, remaps the registry prefix to a constant and
# then builds. Run it instead of calling `cargo build` directly; CI and local
# builds must use the same command or the hashes will not match.
#
# Usage:
#   scripts/build-wasm-reproducible.sh [extra cargo args, e.g. --offline]
#
# Environment:
#   DIRGHA_WASM_REMAP_TO   prefix that replaces $CARGO_HOME (default: /cargo).
#                          Only change this to reproduce a historical artifact;
#                          see docs/release/wasm-reproducibility.md.
#
# Licensed under the Apache License, Version 2.0.
set -euo pipefail
cd "$(dirname "$0")/.."

RUST_VERSION="1.100.1"
TARGET="wasm32-unknown-unknown"
REMAP_TO="${DIRGHA_WASM_REMAP_TO:-/cargo}"
CARGO_HOME_ACTUAL="${CARGO_HOME:-$HOME/.cargo}"

if [ -n "${CARGO_ENCODED_RUSTFLAGS:-}" ]; then
  echo "error: CARGO_ENCODED_RUSTFLAGS is set; it overrides RUSTFLAGS and would drop the path remap" >&2
  exit 1
fi

got="$(rustc --version | awk '{print $2}')"
if [ "$got" != "$RUST_VERSION" ]; then
  cat >&2 <<EOF
error: rustc $got, this build requires rustc $RUST_VERSION.
       Install it with: rustup toolchain install $RUST_VERSION --target $TARGET
       then prepend that toolchain (or set it as the default) and retry.
EOF
  exit 1
fi

if command -v rustup >/dev/null 2>&1 && ! rustup target list --installed | grep -qx "$TARGET"; then
  echo "error: $TARGET is not installed (rustup target add $TARGET)" >&2
  exit 1
fi

RUSTFLAGS="--remap-path-prefix=${CARGO_HOME_ACTUAL}=${REMAP_TO}${RUSTFLAGS:+ $RUSTFLAGS}"
export RUSTFLAGS

echo "rustc $(rustc --version)"
echo "cargo $(cargo --version)"
echo "RUSTFLAGS=$RUSTFLAGS"

cargo build --release --locked --target "$TARGET" -p lokahi-gate "$@"

wasm="${CARGO_TARGET_DIR:-target}/${TARGET}/release/lokahi_gate.wasm"
if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$wasm"
elif command -v shasum >/dev/null 2>&1; then
  shasum -a 256 "$wasm"
else
  openssl dgst -sha256 "$wasm"
fi
