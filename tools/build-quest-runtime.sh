#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/release/trace.sh"; fi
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
# The linker only sees a JNI name. Compile against javac's actual prototypes
# so changes to a Java argument or return type also reach the NDK compiler.
java="$work/java-$abi"
mkdir -p "$java/classes" "$java/headers"
javac --release 8 -classpath "$ANDROID_HOME/platforms/android-36/android.jar" \
  -d "$java/classes" -h "$java/headers" \
  "$root"/apps/tauri/android/java/dev/mediamanager/playback/*.java "$src"/*.java
cp "$sdk/jni/$abi/libopenxr_loader.so" "$dest/"
"$compiler" -std=c17 -D_POSIX_C_SOURCE=200809L -Wall -Wextra -Werror -fPIC -shared -O2 \
  -include "$java/headers/dev_mediamanager_playback_QuestActivity.h" \
  -I"$include" -I"$dest" "$src/session.c" "$src/layers.c" "$src/actions.c" "$src/space.c" "$src/passthrough.c" "$src/color-space.c" \
  "$src/compute.c" "$src/buffer-import.c" "$src/rgb-input.c" -L"$dest" -lopenxr_loader -lvulkan -lEGL -lGLESv3 -landroid -ldl -llog -lm \
  "$page_flags" -Wl,--no-undefined,-soname,libmediamanager_quest.so -o "$dest/libmediamanager_quest.so"
cp "$sdk/META-INF/LICENSE" "$dest/LICENSE"
cp "$sdk/AndroidManifest.xml" "$dest/loader-manifest.xml"
