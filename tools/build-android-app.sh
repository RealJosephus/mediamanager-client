#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/release/trace.sh"; fi

root=$(cd "$(dirname "$0")/.." && pwd)
prefix=$(cd "$1" && pwd)
abi=$2
mode=${3:-release}
case "$abi" in
  arm64-v8a) target=aarch64 ;;
  armeabi-v7a) target=armv7 ;;
  x86_64) target=x86_64 ;;
  *) echo "Unsupported Android ABI: $abi" >&2; exit 2 ;;
esac
case "$mode" in
  debug) flags=(--debug) ;;
  release) flags=() ;;
  *) echo "Choose debug or release" >&2; exit 2 ;;
esac
export NDK_HOME="${ANDROID_NDK_ROOT:?Set ANDROID_NDK_ROOT to the native player toolchain}"
cd "$root"
pnpm --filter @mediamanager/web build
cd "$root/apps/tauri/mobile"
cli=("$root/node_modules/.bin/tauri")
if [ ! -f gen/android/settings.gradle.kts ]; then
  "${cli[@]}" android init --ci --skip-targets-install
fi
# The generated project may still reference an older AndroidX WebKit. Profile
# storage deletion requires the APIs introduced in WebKit 1.13.
app_gradle=gen/android/app/build.gradle.kts
webkit='dependencies { implementation("androidx.webkit:webkit:1.13.0") }'
if ! grep -Fxq "$webkit" "$app_gradle"; then
  printf '\n%s\n' "$webkit" >> "$app_gradle"
fi
main=gen/android/app/src/main
python3 -B "$root/apps/tauri/playback/mask/catalog.py" "$root/packages/plugins" "$main/assets/VideoMasks"
java="$main/java/dev/mediamanager/playback"
mkdir -p "$main/res/values"
node "$root/tools/android-playback-strings.mjs" > "$main/res/values/playback-strings.xml"
mkdir -p "$java" "$main/jniLibs/$abi" "$main/assets/licenses"
cp android/PlaybackPlugin.kt android/PlaybackRenderer.kt android/WebStage.kt android/WebTransfers.kt android/WebIdentity.java ../android/java/dev/mediamanager/playback/*.java "$java/"
quest_build="$root/.test-input/quest"
bash "$root/tools/build-quest-runtime.sh" "$quest_build" "$abi"
if [[ "$abi" == arm64-v8a ]]; then
  depth_build="$root/.test-input/depth-android"
  bash "$root/tools/build-ncnn-android.sh" "$depth_build" "$abi"
  bash "$root/tools/build-quest-depth.sh" "$quest_build" "$abi" "$depth_build/install/$abi" "$main"
fi
cp ../quest/*.java "$java/"
mkdir -p "$main/assets/quest"
cp ../quest/shaders/* "$main/assets/quest/"
cp "$quest_build/$abi/"{libmediamanager_quest,libopenxr_loader}.so "$main/jniLibs/$abi/"
mkdir -p "$main/assets/licenses/openxr"
cp "$quest_build/$abi/LICENSE" ../quest/sources.json "$main/assets/licenses/openxr/"
python3 "$root/tools/configure-quest-app.py" "$main/AndroidManifest.xml" "$quest_build/$abi/loader-manifest.xml"
rules=gen/android/app/proguard-rules.pro
cp ../quest/proguard.pro gen/android/app/quest-playback.pro
if ! grep -Fxq -- '-include quest-playback.pro' "$rules" 2>/dev/null; then
  printf '\n-include quest-playback.pro\n' >> "$rules"
fi
cp -L "$prefix"/lib/*.so "$main/jniLibs/$abi/"
cp -R "$prefix/share/licenses/." "$main/assets/licenses/"
cp "$root/LICENSE" "$main/assets/licenses/MediaManager"
cp "$root/apps/web/dist/THIRD-PARTY-NOTICES.md" "$main/assets/licenses/"
cp "$prefix/share/android-sources.json" "$main/assets/licenses/"
"${cli[@]}" icon android/icons.json --output gen/icons
cp -R gen/icons/android/. "$main/res/"
cp "$main/res/mipmap-anydpi-v26/ic_launcher.xml" "$main/res/mipmap-anydpi-v26/ic_launcher_round.xml"
"${cli[@]}" android build --ci --apk --target "$target" "${flags[@]}"
