#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

node --version
npm --version
cargo --version
rustc --version

npm ci
npm run lint
npm run typecheck
npm run build
npm test
npm run test:coverage
npm run test:pack
npm audit --omit=dev

rustup target add wasm32-unknown-unknown
cargo build --release --target wasm32-unknown-unknown -p lokahi-gate --locked
cargo test --workspace --locked
cargo build --release -p native-host --locked

home="$(mktemp -d)"
trap 'rm -rf "$home"' EXIT
HOME="$home" target/release/dirgha-native-host --help
HOME="$home" target/release/dirgha-native-host --self-test
