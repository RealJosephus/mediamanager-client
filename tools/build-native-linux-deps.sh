#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/release/trace.sh"; fi

work=$(cd "$1" && pwd)
patches=$(cd "$(dirname "$0")/patches" && pwd)
for patch in "$patches"/ffmpeg-{dash-seek,http-preview,sup-seek,teletext-pages}.patch; do
  if ! git -C "$work/ffmpeg" apply --reverse --check "$patch" 2>/dev/null; then
    git -C "$work/ffmpeg" apply "$patch"
  fi
done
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
    --enable-libass --enable-libdav1d --enable-libplacebo --enable-librubberband --enable-libx264 --enable-gnutls \
    --enable-libxml2 --disable-doc --disable-debug --disable-ffplay
  grep -Fx '#define CONFIG_HTTPS_PROTOCOL 1' config_components.h
  grep -Fx '#define CONFIG_DASH_DEMUXER 1' config_components.h
  make -j4
  make install
)
