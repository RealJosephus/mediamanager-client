#!/usr/bin/env bash
set -euo pipefail

work=$(cd "$1" && pwd)
root=$(cd "$(dirname "$0")/.." && pwd)
prefix="$work/install"
mkdir -p "$prefix" "$work/build-ffmpeg"
export PKG_CONFIG_PATH="$prefix/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
export LD_LIBRARY_PATH="$prefix/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

cargo cinstall --release --locked --manifest-path "$work/libdovi/dolby_vision/Cargo.toml" \
  --features capi --prefix "$prefix" --libdir "$prefix/lib"
grep -q 'dovi_parse_unspec62_nalu' "$prefix/include/libdovi/rpu_parser.h"
meson setup "$work/build-placebo" "$work/libplacebo" --prefix "$prefix" --libdir lib --buildtype release \
  --wrap-mode nodownload -Ddemos=false -Dopengl=enabled -Dvulkan=enabled -Dlibdovi=enabled
meson compile -C "$work/build-placebo" -j 4
meson install -C "$work/build-placebo"
(
  cd "$work/build-ffmpeg"
  "$work/ffmpeg/configure" --prefix="$prefix" --disable-static --enable-shared --enable-gpl --enable-version3 \
    --enable-libass --enable-libdav1d --enable-libplacebo --enable-librubberband --enable-libx264 \
    --disable-doc --disable-debug --disable-ffplay
  make -j4
  make install
)
git -C "$work/mpv" apply "$root/tools/patches/mpv-wayland-embed.patch"
git -C "$work/mpv" apply "$root/tools/patches/mpv-spherical-projection.patch"
git -C "$work/mpv" apply "$root/tools/patches/mpv-multiview.patch"
git -C "$work/mpv" apply "$root/tools/patches/mpv-mkv-subtitle-seek.patch"
cp "$root/apps/tauri/playback/multiview/"stereo_pair.{c,h} "$work/mpv/video/decode/"
cp "$root/apps/tauri/playback/wayland/"{context_embedded.c,surface.h} "$work/mpv/video/out/vulkan/"
meson setup "$work/build-mpv" "$work/mpv" --prefix "$prefix" --libdir lib --buildtype release \
  --wrap-mode nodownload -Dgpl=true -Dlibmpv=true -Dcplayer=false -Dx11=enabled -Degl-x11=enabled \
  -Dwayland=enabled -Dvulkan=enabled -Drubberband=enabled
meson compile -C "$work/build-mpv" -j 4
meson install -C "$work/build-mpv"
pkg-config --modversion mpv libplacebo libavcodec libass dovi dav1d rubberband
"$prefix/bin/ffmpeg" -buildconf
