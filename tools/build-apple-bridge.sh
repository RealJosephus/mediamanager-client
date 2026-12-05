#!/usr/bin/env bash
set -euo pipefail

work=$(cd "$1" && pwd)
sdk=$2
prefix="$work/install/$sdk"
source tools/apple-player-target.sh "$sdk"
rustup target add "$rust_target"
rustup component add llvm-tools-preview
RUSTFLAGS="-Lnative=$prefix/lib" cargo build --locked --release --manifest-path apps/tauri/Cargo.toml \
  --target "$rust_target" --target-dir "$work/rust" -p mediamanager-ios
cp "$work/rust/$rust_target/release/libmediamanager_ios.a" "$prefix/lib/"
host=$(rustc -vV | sed -n 's/^host: //p')
rust_nm="$(rustc --print sysroot)/lib/rustlib/$host/bin/llvm-nm"
"$rust_nm" --extern-only --defined-only --just-symbol-name "$prefix/lib/libmediamanager_ios.a" > "$work/exports-$sdk.txt"
for name in create open seek set_paused set_sample_output snapshot free_string destroy; do grep -Fx "_mm_ios_player_$name" "$work/exports-$sdk.txt"; done
