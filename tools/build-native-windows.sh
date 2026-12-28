#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/release/trace.sh"; fi

work=$(cd "$1" && pwd)
patches=$(cd "$(dirname "$0")/patches" && pwd)
prefix="$work/install"
mkdir -p "$prefix" "$work/build-ffmpeg"
export PKG_CONFIG_PATH="$prefix/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
export PATH="$prefix/bin:$PATH"
apply_patch() {
  local repo=$1 patch=$2
  if ! git -C "$repo" apply --reverse --check "$patch" 2>/dev/null; then
    git -C "$repo" apply "$patch"
  fi
}
apply_patch "$work/ffmpeg" "$patches/ffmpeg-dash-seek.patch"
apply_patch "$work/ffmpeg" "$patches/ffmpeg-http-preview.patch"
apply_patch "$work/ffmpeg" "$patches/ffmpeg-sup-seek.patch"
apply_patch "$work/ffmpeg" "$patches/ffmpeg-teletext-pages.patch"
(
  cd "$work/build-ffmpeg"
  "$work/ffmpeg/configure" --prefix="$prefix" --target-os=mingw32 --disable-static --enable-shared \
    --enable-gpl --enable-version3 --enable-libass --enable-libdav1d --enable-libplacebo \
    --enable-librubberband --enable-libx264 --enable-schannel --enable-libxml2 --disable-doc --disable-debug --disable-ffplay
  grep -Fx '#define CONFIG_HTTPS_PROTOCOL 1' config_components.h
  grep -Fx '#define CONFIG_DASH_DEMUXER 1' config_components.h
  make -j4
  make install
)
apply_patch "$work/mpv" "$patches/mpv-mkv-subtitle-seek.patch"
apply_patch "$work/mpv" "$patches/mpv-paused-audio.patch"
apply_patch "$work/mpv" "$patches/mpv-file-track-selection.patch"
apply_patch "$work/mpv" "$patches/mpv-playback-filter-probes.patch"
apply_patch "$work/mpv" "$patches/mpv-foreground-mask.patch"
apply_patch "$work/mpv" "$patches/mpv-timeline-preview.patch"
apply_patch "$work/mpv" "$patches/mpv-subtitle-layout.patch"
apply_patch "$work/mpv" "$patches/mpv-broadcast.patch"
python3 "$(dirname "$patches")/../packages/broadcast-subtitles/prepare.py" "$work"
cp "$(dirname "$patches")/../packages/subtitle-layout/"{layout.c,layout.h,mpv_layout.c,mpv_layout.h} "$work/mpv/sub/"
cp "$(dirname "$patches")/../apps/tauri/playback/mask/"mask-{config.h,player.c,player.h,gpu.c,gpu.h,vo.c,vo.h} "$work/mpv/video/out/"
cp "$(dirname "$patches")/../apps/tauri/playback/preview/"{mm-timeline.h,timeline-cache.inc} "$work/mpv/demux/"
cp "$(dirname "$patches")/../apps/tauri/playback/preview/"{timeline-player.c,timeline-block.h,timeline-decode.c,timeline-decode.h} "$work/mpv/player/"
meson setup "$work/build-mpv" "$work/mpv" --prefix "$(cygpath -m "$prefix")" --buildtype release --libdir lib \
  --wrap-mode nodownload -Dgpl=true -Dlibmpv=true -Dcplayer=false -Dd3d11=enabled -Drubberband=enabled
meson compile -C "$work/build-mpv" -j 4
meson install -C "$work/build-mpv"
pkg-config --modversion mpv libavcodec libass libplacebo dav1d rubberband
"$prefix/bin/ffmpeg" -buildconf
