#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/release/trace.sh"; fi

work=$(cd "$1" && pwd)
patches=$(cd "$(dirname "$0")/patches" && pwd)
tauri=$(cd "$patches/../../apps/tauri" && pwd)
prefix="$work/install"
mkdir -p "$prefix" "$work/build-ffmpeg"
export PKG_CONFIG_PATH="$prefix/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
export DYLD_FALLBACK_LIBRARY_PATH="$prefix/lib:$(brew --prefix)/lib:/usr/local/lib:/usr/lib"
export CFLAGS="-I$(brew --prefix vulkan-headers)/include ${CFLAGS:-}"
export OBJCFLAGS="$CFLAGS ${OBJCFLAGS:-}"
jobs=$(sysctl -n hw.logicalcpu)

apply_patch() {
  local repo=$1 patch=$2
  if ! git -C "$repo" apply --reverse --check "$patch" 2>/dev/null; then
    git -C "$repo" apply "$patch"
  fi
}

bash "$(dirname "$patches")/patch-mpv-moltenvk.sh" "$work"
apply_patch "$work/mpv" "$patches/mpv-apple-sample-output.patch"
cp "$tauri/ios/"{vo_avsamplebuffer.m,ImageSample.h} "$tauri/playback/apple/SamplePixels.h" "$work/mpv/video/out/"
apply_patch "$work/ffmpeg" "$patches/ffmpeg-dash-seek.patch"
apply_patch "$work/ffmpeg" "$patches/ffmpeg-http-preview.patch"
apply_patch "$work/ffmpeg" "$patches/ffmpeg-sup-seek.patch"
apply_patch "$work/ffmpeg" "$patches/ffmpeg-teletext-pages.patch"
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
apply_patch "$work/libplacebo" "$patches/libplacebo-moltenvk-image-copy.patch"

cargo cinstall --release --locked --manifest-path "$work/libdovi/dolby_vision/Cargo.toml" \
  --features capi --prefix "$prefix" --libdir "$prefix/lib"
grep -q 'dovi_parse_unspec62_nalu' "$prefix/include/libdovi/rpu_parser.h"
meson setup "$work/build-placebo" "$work/libplacebo" --prefix "$prefix" --libdir lib --buildtype release \
  --wrap-mode nodownload -Ddemos=false -Dopengl=disabled -Dvulkan=enabled -Dlibdovi=enabled
meson compile -C "$work/build-placebo" -j "$jobs"
meson install -C "$work/build-placebo"
(
  cd "$work/build-ffmpeg"
  xml=$(brew --prefix libxml2)
  export PKG_CONFIG_PATH="$xml/lib/pkgconfig:$PKG_CONFIG_PATH"
  "$work/ffmpeg/configure" --prefix="$prefix" --disable-static --enable-shared --enable-gpl --enable-version3 \
    --enable-libass --enable-libdav1d --enable-libplacebo --enable-librubberband --enable-libx264 --enable-securetransport \
    --enable-libxml2 --enable-videotoolbox --extra-cflags="-I$xml/include" --disable-doc --disable-debug --disable-ffplay
  for codec in H264 HEVC; do grep -Fx "#define CONFIG_${codec}_VIDEOTOOLBOX_HWACCEL 1" config_components.h; done
  grep -Fx '#define CONFIG_HTTPS_PROTOCOL 1' config_components.h
  grep -Fx '#define CONFIG_DASH_DEMUXER 1' config_components.h
  make -j"$jobs"
  make install
)
meson setup "$work/build-mpv" "$work/mpv" --prefix "$prefix" --libdir lib --buildtype release --wrap-mode nodownload \
  -Dgpl=true -Dlibmpv=true -Dcplayer=false -Dcocoa=enabled -Dswift-build=enabled -Dmoltenvk=enabled -Dvulkan=enabled \
  -Davfoundation=enabled -Dvideotoolbox-pl=enabled -Drubberband=enabled
for feature in VULKAN MOLTENVK AVFOUNDATION AVSAMPLEBUFFER VIDEOTOOLBOX_PL; do
  grep -Fx "#define HAVE_$feature 1" "$work/build-mpv/config.h"
done
grep -Fq 'video/out/vo_avsamplebuffer.m' "$work/build-mpv/compile_commands.json"
meson compile -C "$work/build-mpv" -j "$jobs"
meson install -C "$work/build-mpv"
otool -L "$prefix/lib/libmpv.dylib" | grep -F 'AVFoundation.framework'
shasum -a 256 "$work/mpv/video/out/"{vo_avsamplebuffer.m,ImageSample.h,SamplePixels.h} "$prefix/lib/libmpv.dylib"
pkg-config --modversion mpv libplacebo libavcodec libass dovi dav1d rubberband
"$prefix/bin/ffmpeg" -buildconf
