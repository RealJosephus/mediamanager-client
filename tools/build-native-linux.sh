#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/release/trace.sh"; fi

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

apply_patch() {
  local repo=$1 patch=$2
  if ! git -C "$repo" apply --reverse --check "$patch" 2>/dev/null; then
    git -C "$repo" apply "$patch"
  fi
}

apply_patch "$work/mpv" "$root/tools/patches/mpv-wayland-embed.patch"
apply_patch "$work/mpv" "$root/tools/patches/mpv-spherical-projection.patch"
apply_patch "$work/mpv" "$root/tools/patches/mpv-multiview.patch"
apply_patch "$work/mpv" "$root/tools/patches/mpv-mkv-subtitle-seek.patch"
apply_patch "$work/mpv" "$root/tools/patches/mpv-paused-audio.patch"
apply_patch "$work/mpv" "$root/tools/patches/mpv-file-track-selection.patch"
apply_patch "$work/mpv" "$root/tools/patches/mpv-playback-filter-probes.patch"
apply_patch "$work/mpv" "$root/tools/patches/mpv-foreground-mask.patch"
apply_patch "$work/mpv" "$root/tools/patches/mpv-timeline-preview.patch"
apply_patch "$work/mpv" "$root/tools/patches/mpv-subtitle-layout.patch"
apply_patch "$work/mpv" "$root/tools/patches/mpv-broadcast.patch"
python3 "$root/packages/broadcast-subtitles/prepare.py" "$work"
cp "$root/packages/subtitle-layout/"{layout.c,layout.h,mpv_layout.c,mpv_layout.h} "$work/mpv/sub/"
cp "$root/apps/tauri/playback/mask/"mask-{config.h,player.c,player.h,gpu.c,gpu.h,vo.c,vo.h} "$work/mpv/video/out/"
cp "$root/apps/tauri/playback/preview/"{mm-timeline.h,timeline-cache.inc} "$work/mpv/demux/"
cp "$root/apps/tauri/playback/preview/"{timeline-player.c,timeline-block.h,timeline-decode.c,timeline-decode.h} "$work/mpv/player/"
cp "$root/apps/tauri/playback/multiview/"stereo_pair.{c,h} "$work/mpv/video/decode/"
cp "$root/apps/tauri/playback/wayland/"{context_embedded.c,surface.h} "$work/mpv/video/out/vulkan/"
meson setup "$work/build-mpv" "$work/mpv" --prefix "$prefix" --libdir lib --buildtype release \
  --wrap-mode nodownload -Dgpl=true -Dlibmpv=true -Dcplayer=false -Dx11=enabled -Degl-x11=enabled \
  -Dwayland=enabled -Dvulkan=enabled -Drubberband=enabled
meson compile -C "$work/build-mpv" -j 4
meson install -C "$work/build-mpv"
pkg-config --modversion mpv libplacebo libavcodec libass dovi dav1d rubberband
"$prefix/bin/ffmpeg" -buildconf
