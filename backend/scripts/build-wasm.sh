#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT/backend/rust-core"
echo "[1/3] Running Rust unit tests (SHA-256, PBKDF2, Argon2id, VND ledger, Vietnamese fold)..."
cargo test

echo "[2/3] Building release WASM (wasm32-unknown-unknown)..."
rustup target add wasm32-unknown-unknown >/dev/null 2>&1 || true
cargo build --target wasm32-unknown-unknown --release

mkdir -p "$ROOT/frontend/wasm"
cp target/wasm32-unknown-unknown/release/money_core.wasm "$ROOT/frontend/wasm/money_core.wasm"
printf '{"compiled":true,"compiler":"rustc-wasm32-unknown-unknown"}\n' > "$ROOT/frontend/wasm/manifest.json"
ls -lh "$ROOT/frontend/wasm/money_core.wasm"

echo "[3/3] Running JS & Security verification suites..."
cd "$ROOT"
node backend/scripts/run-tests.mjs
