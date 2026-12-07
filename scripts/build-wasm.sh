#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
vault_target="${CARGO_TARGET_DIR:-target}"

# wasm-bindgen consumes linker feature metadata before it strips the final module.
CARGO_PROFILE_RELEASE_STRIP=debuginfo cargo build --locked --release --package vault-wasm \
  --target wasm32-unknown-unknown --target-dir "$vault_target"
wasm-bindgen --remove-name-section --remove-producers-section --target web --out-name vault --out-dir web/wasm \
  "$vault_target/wasm32-unknown-unknown/release/vault_wasm.wasm"

if ! command -v wasm-opt >/dev/null 2>&1; then
  echo "wasm-opt (Binaryen) is required" >&2
  exit 1
fi

wasm_out="web/wasm/vault_bg.wasm"
wasm_tmp="web/wasm/vault_bg.wasm.opt"
wasm-opt -Oz --strip-debug \
  --enable-bulk-memory --enable-mutable-globals \
  --enable-nontrapping-float-to-int --enable-sign-ext \
  --enable-reference-types --enable-multivalue \
  "$wasm_out" -o "$wasm_tmp"
mv -f "$wasm_tmp" "$wasm_out"
