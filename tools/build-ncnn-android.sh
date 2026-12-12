#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/release/trace.sh"; fi

root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$1"
work=$(cd "$1" && pwd)
abi=$2
ANDROID_API=26
source "$root/tools/android-toolchain.sh"
pin="$root/apps/tauri/depth/ncnn.json"
stamp=$(sha256sum "$0" "$pin" "$root/tools/android-toolchain.sh" "$root/tools/patches/ncnn-vulkan-secondary.patch" "$ndk/source.properties" |
  awk '{print $1}' | sha256sum | cut -d' ' -f1)
if [[ -s "$prefix/lib/libncnn.so" && -s "$prefix/share/licenses/glslang/LICENSE.txt" &&
      -f "$prefix/build.sha256" && "$(cat "$prefix/build.sha256")" == "$stamp" ]]; then exit 0; fi
url=$(jq -er .archive "$pin")
archive="$work/${url##*/}"
archive_sha=$(jq -er .sha256 "$pin")
if [[ ! -s "$archive" ]] || ! echo "$archive_sha  $archive" | sha256sum --check >/dev/null 2>&1; then
  rm -f "$archive.part"
  curl -fsSL --retry 3 "$url" -o "$archive.part"
  echo "$archive_sha  $archive.part" | sha256sum --check
  mv -f "$archive.part" "$archive"
fi
echo "$archive_sha  $archive" | sha256sum --check
src="$work/source-$archive_sha"
unzip -o -q "$archive" -d "$src"
if ! patch -s -R -p1 --dry-run -d "$src" < "$root/tools/patches/ncnn-vulkan-secondary.patch" >/dev/null 2>&1; then
  patch -s -d "$src" -p1 < "$root/tools/patches/ncnn-vulkan-secondary.patch"
fi
cpu_flags=()
case "$abi" in
  x86_64) cpu_flags=(-DNCNN_AVX=OFF) ;;
  arm64-v8a) cpu_flags=(-DNCNN_ARM82=OFF) ;;
esac
cmake --fresh -S "$src" -B "$work/build/$abi" -G Ninja \
  -DCMAKE_EXPORT_COMPILE_COMMANDS=ON \
  -DCMAKE_TOOLCHAIN_FILE="$ndk/build/cmake/android.toolchain.cmake" -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_INSTALL_PREFIX="$prefix" -DANDROID_ABI="$abi" -DANDROID_PLATFORM="android-$ANDROID_API" \
  -DANDROID_STL=c++_shared -DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON \
  -DNCNN_VULKAN=ON -DNCNN_SIMPLEVK=OFF -DNCNN_PLATFORM_API=ON -DNCNN_SHARED_LIB=ON -DNCNN_OPENMP=OFF -DNCNN_RUNTIME_CPU=OFF "${cpu_flags[@]}" \
  -DNCNN_BUILD_TOOLS=OFF -DNCNN_BUILD_EXAMPLES=OFF -DNCNN_BUILD_BENCHMARK=OFF
cmake --build "$work/build/$abi" --parallel "${BUILD_JOBS:-3}"
cmake --install "$work/build/$abi"
mkdir -p "$prefix/share/licenses/ncnn" "$prefix/share/licenses/glslang"
cp "$src/LICENSE.txt" "$prefix/share/licenses/ncnn/"
cp "$src/glslang/LICENSE.txt" "$prefix/share/licenses/glslang/"
echo "$stamp" > "$prefix/build.sha256"
