#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/release/trace.sh"; fi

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
header=apps/tauri/mobile/ios/Bridge/MMMetalPlayer.h
grep -Eo 'mm_ios_player_[[:alnum:]_]+' "$header" | sort -u | while IFS= read -r symbol; do
  grep -Fxq "_$symbol" "$work/exports-$sdk.txt" || { echo "Missing $sdk playback export: $symbol" >&2; exit 1; }
done
