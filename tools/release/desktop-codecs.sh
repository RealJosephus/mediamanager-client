#!/usr/bin/env bash
# Build the codec dependencies that the development builds take from the runner.
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/trace.sh"; fi
target=$1
work=$2
mkdir -p "$work"
work=$(cd "$work" && pwd)
prefix="$work/install"
mkdir -p "$prefix/share/licenses"
jq -s '.[0] + (.[1] | {libass,dav1d,rubberband})' apps/tauri/native-sources.json apps/tauri/codec-dependencies.json \
  > "$work/desktop-sources.json"
bash tools/fetch-codec-sources.sh "$work" "$work/desktop-sources.json" "$prefix/share/licenses"
export PKG_CONFIG_PATH="$prefix/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
export PATH="$prefix/bin:$PATH"
meson_prefix=$prefix
if [[ "$target" == macos ]]; then export LDFLAGS="-Wl,-headerpad_max_install_names ${LDFLAGS:-}"; fi
if [[ "$target" == windows ]]; then meson_prefix=$(cygpath -m "$prefix"); fi
build_meson() {
  local name=$1
  shift
  meson setup "$work/build-$name" "$work/$name" --prefix "$meson_prefix" --libdir lib --buildtype release --wrap-mode nodownload "$@"
  meson compile -C "$work/build-$name" -j4
  meson install -C "$work/build-$name"
}
build_meson dav1d -Denable_tools=false -Denable_tests=false
build_meson libass -Dtest=disabled
build_meson rubberband -Dauto_features=disabled -Dfft=builtin -Dresampler=builtin
if [[ "$target" == windows ]]; then
  cargo cinstall --release --locked --target x86_64-pc-windows-gnu --library-type staticlib \
    --manifest-path "$work/libdovi/dolby_vision/Cargo.toml" --features capi --prefix "$meson_prefix" --libdir "$meson_prefix/lib"
  build_meson libplacebo -Ddemos=false -Dopengl=enabled -Dvulkan=enabled -Dlibdovi=enabled
fi
bash "tools/build-native-$target.sh" "$work"
