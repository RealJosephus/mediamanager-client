#!/usr/bin/env bash
set -euo pipefail

work=$(cd "$1" && pwd)
abi=$2
ndk=${ANDROID_NDK_ROOT:?Set ANDROID_NDK_ROOT to the Android NDK directory}
api=23
case "$abi" in
  arm64-v8a) arch=aarch64; cpu=armv8-a; triple=aarch64-linux-android ;;
  armeabi-v7a) arch=arm; cpu=armv7-a; triple=armv7a-linux-androideabi ;;
  x86_64) arch=x86_64; cpu=generic; triple=x86_64-linux-android ;;
  *) echo "Unsupported Android ABI: $abi" >&2; exit 2 ;;
esac
toolchain="$ndk/toolchains/llvm/prebuilt/linux-x86_64"
export PATH="$toolchain/bin:$PATH"
compiler="$triple$api-clang"
prefix="$work/install/$abi"
build="$work/build-$abi"
mkdir -p "$prefix" "$build"
cd "$build"
"$work/ffmpeg/configure" --prefix="$prefix" --target-os=android --enable-cross-compile --sysroot="$toolchain/sysroot" \
  --arch="$arch" --cpu="$cpu" --cc="$compiler" --cxx="$compiler++" --as="$compiler" --ld="$compiler" \
  --ar=llvm-ar --nm=llvm-nm --ranlib=llvm-ranlib --strip=llvm-strip \
  --enable-gpl --enable-version3 --enable-shared --disable-static --disable-autodetect \
  --enable-jni --enable-mediacodec --enable-zlib --enable-pic --extra-ldflags='-Wl,-z,max-page-size=16384,-z,common-page-size=16384' \
  --disable-debug --disable-doc --disable-ffplay --disable-ffprobe
make -j"${BUILD_JOBS:-4}"
make install
grep -Fx '#define CONFIG_H264_MEDIACODEC_DECODER 1' config_components.h
grep -Fx '#define CONFIG_HEVC_MEDIACODEC_DECODER 1' config_components.h
for codec in TRUEHD DCA FLAC ALAC HEVC; do grep -Fx "#define CONFIG_${codec}_DECODER 1" config_components.h; done
mkdir -p "$prefix/share/licenses/ffmpeg" "$prefix/share/ffmpeg"
cp "$work"/ffmpeg/COPYING* "$work/ffmpeg/LICENSE.md" "$prefix/share/licenses/ffmpeg/"
cp config.h "$prefix/share/ffmpeg/build-config.h"
