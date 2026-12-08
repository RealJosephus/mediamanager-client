#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$1"
work=$(cd "$1" && pwd)
abi=$2
ANDROID_API=24
source "$root/tools/android-toolchain.sh"
src="$root/apps/tauri/quest"
version=$(jq -er .version "$src/sources.json")
sdk="$work/openxr-$version"
archive="$sdk.aar"
archive_sha=$(jq -er .sha256 "$src/sources.json")
if [[ ! -s "$archive" ]] || ! echo "$archive_sha  $archive" | sha256sum -c - >/dev/null 2>&1; then
  rm -f "$archive.part"
  curl -fsSL --retry 3 "$(jq -er .archive "$src/sources.json")" -o "$archive.part"
  echo "$archive_sha  $archive.part" | sha256sum -c -
  mv -f "$archive.part" "$archive"
fi
echo "$archive_sha  $archive" | sha256sum -c -
unzip -o -q "$archive" -d "$sdk"
include="$sdk/prefab/modules/headers/include"
dest="$work/$abi"
mkdir -p "$dest"
cp "$sdk/jni/$abi/libopenxr_loader.so" "$dest/"
shader_tools="$ndk/shader-tools/$host_tag"
if [[ ! -x "$shader_tools/glslc" && -x "$ndk/shader-tools/darwin-x86_64/glslc" ]]; then shader_tools="$ndk/shader-tools/darwin-x86_64"; fi
"$shader_tools/glslc" --target-env=vulkan1.1 -mfmt=num "$root/packages/plugins/zipdepth/rgb.comp" -o "$dest/zipdepth-rgb.inc"
"$compiler" -std=c17 -D_POSIX_C_SOURCE=200809L -Wall -Wextra -Werror -fPIC -shared -O2 \
  -I"$include" -I"$dest" "$src/session.c" "$src/layers.c" "$src/actions.c" "$src/space.c" "$src/passthrough.c" "$src/color-space.c" \
  "$src/compute.c" "$src/buffer-import.c" "$src/rgb-input.c" -L"$dest" -lopenxr_loader -lvulkan -lEGL -lGLESv3 -landroid -ldl -llog -lm \
  "$page_flags" -Wl,--no-undefined,-soname,libmediamanager_quest.so -o "$dest/libmediamanager_quest.so"
cp "$sdk/META-INF/LICENSE" "$dest/LICENSE"
cp "$sdk/AndroidManifest.xml" "$dest/loader-manifest.xml"
