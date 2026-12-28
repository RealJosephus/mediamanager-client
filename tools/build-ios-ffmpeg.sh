#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/release/trace.sh"; fi

work=$(cd "$1" && pwd)
sdk=$2
source "$(dirname "$0")/apple-player-target.sh" "$sdk"
prefix="$work/install/$sdk"
simulator_patch=$(cd "$(dirname "$0")/patches" && pwd)/ffmpeg-ios-simulator-videotoolbox.patch
if [[ "$sdk" == *simulator ]] && ! git -C "$work/ffmpeg" apply --reverse --check "$simulator_patch" 2>/dev/null; then
  git -C "$work/ffmpeg" apply "$simulator_patch"
fi
sdkroot=$(xcrun --sdk "$sdk" --show-sdk-path)
cc=$(xcrun --sdk "$sdk" --find clang)
cxx=$(xcrun --sdk "$sdk" --find clang++)
deps=()
if [[ ${3:-} == --with-player-libraries ]]; then
  patches=$(cd "$(dirname "$0")/patches" && pwd)
  for patch in "$patches"/ffmpeg-{ios-rubberband-libcxx,dash-seek,http-preview,sup-seek,teletext-pages}.patch; do
    if ! git -C "$work/ffmpeg" apply --reverse --check "$patch" 2>/dev/null; then
      git -C "$work/ffmpeg" apply "$patch"
    fi
  done
  export PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig" PKG_CONFIG_PATH=
  deps=(--pkg-config=pkg-config --pkg-config-flags=--static --enable-libass --enable-libdav1d --enable-libplacebo --enable-librubberband
    --enable-libxml2 --extra-cflags="-I$prefix/include")
fi
mkdir -p "$prefix/share/licenses/ffmpeg" "$work/build-$sdk"
cd "$work/build-$sdk"
"$work/ffmpeg/configure" --prefix="$prefix" --target-os=darwin --arch=aarch64 --enable-cross-compile --sysroot="$sdkroot" \
  --cc="$cc" --cxx="$cxx" --as="$cc -target $triple" --ld="$cc" --ar="$(xcrun --find ar)" --ranlib="$(xcrun --find ranlib)" \
  --extra-cflags="-target $triple" --extra-cxxflags="-target $triple" --extra-objcflags="-target $triple" \
  --extra-ldflags="-target $triple" \
  --enable-static --disable-shared --enable-pic --enable-gpl --enable-version3 --disable-autodetect \
  --enable-videotoolbox --enable-audiotoolbox --enable-securetransport --enable-zlib --disable-debug --disable-doc --disable-programs \
  ${deps[@]+"${deps[@]}"}
if [[ ${3:-} == --with-player-libraries ]]; then grep -Fx '#define CONFIG_DASH_DEMUXER 1' config_components.h; fi
make -j"$(sysctl -n hw.logicalcpu)"
make install
for codec in H264 HEVC TRUEHD DCA FLAC ALAC; do grep -Fx "#define CONFIG_${codec}_DECODER 1" config_components.h; done
for codec in H264 HEVC; do grep -Fx "#define CONFIG_${codec}_VIDEOTOOLBOX_HWACCEL 1" config_components.h; done
grep -Fx '#define CONFIG_HTTPS_PROTOCOL 1' config_components.h
cp "$work"/ffmpeg/COPYING* "$work/ffmpeg/LICENSE.md" "$prefix/share/licenses/ffmpeg/"
git -C "$work/ffmpeg" rev-parse HEAD > "$prefix/share/ffmpeg-revision"
xcrun lipo "$prefix/lib/libavcodec.a" -verify_arch arm64
shasum -a 256 "$prefix/lib/libavcodec.a"
