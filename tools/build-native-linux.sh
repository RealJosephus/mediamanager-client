#!/usr/bin/env bash
set -euo pipefail

work=$(cd "$1" && pwd)
root=$(cd "$(dirname "$0")/.." && pwd)
prefix="$work/install"
case "${2:-}" in
  '') bash "$root/tools/build-native-linux-deps.sh" "$work" ;;
  --player-only) ;;
  *) echo "Usage: $0 WORK [--player-only]" >&2; exit 2 ;;
esac
export PKG_CONFIG_PATH="$prefix/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
export LD_LIBRARY_PATH="$prefix/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

git -C "$work/mpv" apply "$root/tools/patches/mpv-wayland-embed.patch"
git -C "$work/mpv" apply "$root/tools/patches/mpv-spherical-projection.patch"
git -C "$work/mpv" apply "$root/tools/patches/mpv-multiview.patch"
git -C "$work/mpv" apply "$root/tools/patches/mpv-mkv-subtitle-seek.patch"
git -C "$work/mpv" apply "$root/tools/patches/mpv-file-track-selection.patch"
cp "$root/apps/tauri/playback/multiview/"stereo_pair.{c,h} "$work/mpv/video/decode/"
cp "$root/apps/tauri/playback/wayland/"{context_embedded.c,surface.h} "$work/mpv/video/out/vulkan/"
meson setup "$work/build-mpv" "$work/mpv" --prefix "$prefix" --libdir lib --buildtype release \
  --wrap-mode nodownload -Dgpl=true -Dlibmpv=true -Dcplayer=false -Dx11=enabled -Degl-x11=enabled \
  -Dwayland=enabled -Dvulkan=enabled -Drubberband=enabled
meson compile -C "$work/build-mpv" -j 4
meson install -C "$work/build-mpv"
pkg-config --modversion mpv libplacebo libavcodec libass dovi dav1d rubberband
"$prefix/bin/ffmpeg" -buildconf
