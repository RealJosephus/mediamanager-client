#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/release/trace.sh"; fi

work=$(cd "$1" && pwd)
abi=$2
tools_dir=$(cd "$(dirname "$0")" && pwd)
source "$tools_dir/android-toolchain.sh"
rustup target add "$rust_target"
linker="CARGO_TARGET_${rust_target^^}_LINKER"
export RUSTFLAGS="-Lnative=$prefix/lib -Clink-arg=-Wl,-rpath-link,$prefix/lib -Clink-arg=$page_flags"
export BINDGEN_EXTRA_CLANG_ARGS="--target=$triple${ANDROID_API:-23} --sysroot=$toolchain/sysroot -I$prefix/include"
env "${linker//-/_}=$compiler" "CC_${rust_target//-/_}=$compiler" "AR_${rust_target//-/_}=llvm-ar" \
  cargo build --manifest-path "$tools_dir/../apps/tauri/Cargo.toml" --locked \
  -p mediamanager-android --release --target "$rust_target" --target-dir "$work/rust-target"
cp "$work/rust-target/$rust_target/release/libmediamanager_android.so" "$prefix/lib/"
mkdir -p "$prefix/share/licenses/sqlite"
cp "$tools_dir"/../apps/tauri/storage/licenses/*.txt "$prefix/share/licenses/sqlite/"
