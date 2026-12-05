#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
vault_target="${CARGO_TARGET_DIR:-target}"

# wasm-bindgen consumes linker feature metadata before it strips the final module.
CARGO_PROFILE_RELEASE_STRIP=debuginfo cargo build --locked --release --package vault-wasm \
  --target wasm32-unknown-unknown --target-dir "$vault_target"
wasm-bindgen --remove-name-section --remove-producers-section --target web --out-name vault --out-dir web/wasm \
  "$vault_target/wasm32-unknown-unknown/release/vault_wasm.wasm"
