#!/usr/bin/env bash
set -euo pipefail

work=$(cd "$1" && pwd)
patches=$(cd "$(dirname "$0")/patches" && pwd)
prefix="$work/install"
mkdir -p "$prefix" "$work/build-ffmpeg"
export PKG_CONFIG_PATH="$prefix/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
export DYLD_FALLBACK_LIBRARY_PATH="$prefix/lib:$(brew --prefix)/lib:/usr/local/lib:/usr/lib"
export CFLAGS="-I$(brew --prefix vulkan-headers)/include ${CFLAGS:-}"
export OBJCFLAGS="$CFLAGS ${OBJCFLAGS:-}"
jobs=$(sysctl -n hw.logicalcpu)

upstream=288527dffbc6d3e63cce147fc7b520c64a791603
patch="$work/mpvkit-moltenvk.patch"
curl --fail --location --retry 3 "https://raw.githubusercontent.com/mpvkit/MPVKit/$upstream/Sources/BuildScripts/patch/libmpv/0001-player-add-moltenvk-context.patch" -o "$patch"
echo "6f3625c0179f9b5665ab8b8b0d3c01a01e6ea0e67ad3e0e32b24a924c6804c07  $patch" | shasum -a 256 -c -
git -C "$work/mpv" apply --ignore-space-change "$patch"
git -C "$work/mpv" apply "$patches/mpv-moltenvk-resize.patch"
git -C "$work/libplacebo" apply "$patches/libplacebo-moltenvk-image-copy.patch"

cargo cinstall --release --locked --manifest-path "$work/libdovi/dolby_vision/Cargo.toml" \
  --features capi --prefix "$prefix" --libdir "$prefix/lib"
grep -q 'dovi_parse_unspec62_nalu' "$prefix/include/libdovi/rpu_parser.h"
meson setup "$work/build-placebo" "$work/libplacebo" --prefix "$prefix" --libdir lib --buildtype release \
  --wrap-mode nodownload -Ddemos=false -Dopengl=disabled -Dvulkan=enabled -Dlibdovi=enabled
meson compile -C "$work/build-placebo" -j "$jobs"
meson install -C "$work/build-placebo"
(
  cd "$work/build-ffmpeg"
  "$work/ffmpeg/configure" --prefix="$prefix" --disable-static --enable-shared --enable-gpl --enable-version3 \
    --enable-libass --enable-libdav1d --enable-libplacebo --enable-librubberband --enable-libx264 \
    --disable-doc --disable-debug --disable-ffplay
  make -j"$jobs"
  make install
)
meson setup "$work/build-mpv" "$work/mpv" --prefix "$prefix" --libdir lib --buildtype release --wrap-mode nodownload \
  -Dgpl=true -Dlibmpv=true -Dcplayer=false -Dcocoa=enabled -Dswift-build=enabled -Dmoltenvk=enabled -Dvulkan=enabled -Drubberband=enabled
meson compile -C "$work/build-mpv" -j "$jobs"
meson install -C "$work/build-mpv"
pkg-config --modversion mpv libplacebo libavcodec libass dovi dav1d rubberband
"$prefix/bin/ffmpeg" -buildconf
