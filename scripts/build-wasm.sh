#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
vault_target="${CARGO_TARGET_DIR:-target}"

cargo build --locked --release --package vault-wasm \
  --target wasm32-unknown-unknown --target-dir "$vault_target"
wasm-bindgen --target web --out-name vault --out-dir web/wasm \
  "$vault_target/wasm32-unknown-unknown/release/vault_wasm.wasm"
