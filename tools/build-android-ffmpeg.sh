#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/release/trace.sh"; fi

work=$(cd "$1" && pwd)
abi=$2
source "$(dirname "$0")/android-toolchain.sh"
patches=$(cd "$(dirname "$0")/patches" && pwd)
for patch in "$patches"/ffmpeg-android-{drain,decoder-color}.patch "$patches/ffmpeg-dash-seek.patch"; do
  if ! git -C "$work/ffmpeg" apply --reverse --check "$patch" 2>/dev/null; then
    git -C "$work/ffmpeg" apply "$patch"
  fi
done
deps=()
if [[ ${3:-} == --with-player-libraries ]]; then
  export PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig" PKG_CONFIG_PATH=
  deps=(--pkg-config=pkg-config --pkg-config-flags=--static --enable-libass --enable-libdav1d --enable-libplacebo --enable-librubberband --enable-mbedtls
    --enable-libxml2 --extra-cflags="-I$prefix/include")
fi
build="$work/build-$abi"
mkdir -p "$prefix" "$build"
cd "$build"
"$work/ffmpeg/configure" --prefix="$prefix" --target-os=android --enable-cross-compile --sysroot="$toolchain/sysroot" \
  --arch="$arch" --cpu="${cpu/x86_64/generic}" --cc="$compiler" --cxx="$compiler++" --as="$compiler" --ld="$compiler" \
  --ar=llvm-ar --nm=llvm-nm --ranlib=llvm-ranlib --strip=llvm-strip \
  --enable-gpl --enable-version3 --enable-shared --disable-static --disable-autodetect \
  --enable-jni --enable-mediacodec --enable-zlib --enable-pic --extra-ldflags="$page_flags -Wl,-rpath-link,$prefix/lib" "${deps[@]}" \
  --disable-debug --disable-doc --disable-ffplay --disable-ffprobe
if [[ ${3:-} == --with-player-libraries ]]; then
  grep -Fx '#define CONFIG_HTTPS_PROTOCOL 1' config_components.h
  grep -Fx '#define CONFIG_DASH_DEMUXER 1' config_components.h
fi
make -j"${BUILD_JOBS:-4}"
make install
grep -Fx '#define CONFIG_H264_MEDIACODEC_DECODER 1' config_components.h
grep -Fx '#define CONFIG_HEVC_MEDIACODEC_DECODER 1' config_components.h
for codec in TRUEHD DCA FLAC ALAC HEVC; do grep -Fx "#define CONFIG_${codec}_DECODER 1" config_components.h; done
mkdir -p "$prefix/share/licenses/ffmpeg" "$prefix/share/ffmpeg"
cp "$work"/ffmpeg/COPYING* "$work/ffmpeg/LICENSE.md" "$prefix/share/licenses/ffmpeg/"
cp config.h "$prefix/share/ffmpeg/build-config.h"
git -C "$work/ffmpeg" rev-parse HEAD > "$prefix/share/ffmpeg-revision"
