#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/release/trace.sh"; fi

root=$(cd "$(dirname "$0")/.." && pwd)
work=$(cd "$1" && pwd)
abi=$2
ncnn=$(cd "$3" && pwd)
ANDROID_API=26
source "$root/tools/android-toolchain.sh"
dest="$work/$abi"
src="$root/apps/tauri/depth"
test -s "$dest/libmediamanager_quest.so"
"$compiler++" -std=c++17 -Wall -Wextra -Werror -fPIC -shared -O2 -pthread \
  -include "$work/java-$abi/headers/dev_mediamanager_playback_QuestDepth.h" \
  -isystem "$ncnn/include/ncnn" -I"$root/apps/tauri/quest" \
  "$src"/{android-input,vulkan-model,shared-depth,movie-inference,movie-renderer,quest-depth}.cpp \
  -L"$dest" -L"$ncnn/lib" -lmediamanager_quest -lncnn -lvulkan -lEGL -lGLESv3 -lmediandk -landroid -ldl -llog \
  -Wl,--no-undefined,-soname,libmediamanager_depth.so "$page_flags" -o "$dest/libmediamanager_depth.so"
cp -L "$ncnn/lib/libncnn.so" "$dest/"

# The regular Android runtime stays loadable on API 24. Only the arm64 APK installs this optional host.
if [[ $# -ge 4 ]]; then
  main=$4
  test "$abi" = arm64-v8a
  mkdir -p "$main/jniLibs/$abi" "$main/assets/licenses"
  cp "$dest/"{libmediamanager_depth,libncnn}.so "$main/jniLibs/$abi/"
  cp -R "$ncnn/share/licenses/." "$main/assets/licenses/"
  node "$root/tools/quest-depth-plugins.mjs" "$main/assets"
fi
