#!/usr/bin/env bash
set -euo pipefail

sdk="$ANDROID_HOME/build-tools/36.0.0"
api="$ANDROID_HOME/platforms/android-36/android.jar"
src=tests/native/android-transfer
out="$PWD/.test-input/android-transfer"
target=dev.mediamanager.client
fixture=dev.mediamanager.transfertest

case "$1" in
  build)
    app=$(realpath "${2:?Expected the debug APK}")
    # AGP can keep its debug store under a version-specific directory.
    # Ask the generated project which signing configuration produced this APK.
    store=$(cd apps/tauri/mobile/gen/android && bash gradlew --offline --console=plain -q :app:signingReport \
      | awk '$1 == "Variant:" { debug = tolower($2) ~ /debug$/ }
             debug && $1 == "Store:" && !found { sub(/^[[:space:]]*Store:[[:space:]]*/, ""); print; found=1 }')
    test -s "$store" || { echo "Gradle did not identify a debug signing store" >&2; exit 1; }
    # Compile against the classes used for the debug APK. The probe only
    # packages its own instrumentation and relies on the target's Kotlin runtime.
    class=dev/mediamanager/playback/WebTransfers.class
    compiled=$(find apps/tauri/mobile/gen/android/app/build -path "*/$class" -type f -print -quit)
    stdlib=$(find "${GRADLE_USER_HOME:-$HOME/.gradle}/caches/modules-2/files-2.1/org.jetbrains.kotlin/kotlin-stdlib" \
      -name 'kotlin-stdlib-[0-9]*.jar' ! -name '*-sources.jar' -print | sort -V | tail -n 1)
    test -s "$compiled"
    test -s "$stdlib"
    classes=${compiled%/$class}
    activity=dev/mediamanager/playback/QuestActivity.class
    headset=$(find apps/tauri/mobile/gen/android/app/build -path "*/$activity" -type f -print -quit)
    test -s "$headset"
    java_classes=${headset%/$activity}
    mkdir -p "$out/classes"
    javac --release 8 -classpath "$api:$classes:$java_classes:$stdlib" -d "$out/classes" "$src"/*.java
    jar cf "$out/probe.jar" -C "$out/classes" .
    "$sdk/d8" --min-api 24 --lib "$api" --classpath "$stdlib" --classpath "$classes" --classpath "$java_classes" \
      --output "$out" "$out/probe.jar"
    "$sdk/aapt2" link -I "$api" --manifest "$src/AndroidManifest.xml" -o "$out/unsigned.apk"
    cd "$out"
    zip -q -0 unsigned.apk classes.dex
    "$sdk/zipalign" -f 4 unsigned.apk aligned.apk
    "$sdk/apksigner" sign --ks "$store" --ks-pass pass:android --out probe.apk aligned.apk
    signer() {
      "$sdk/apksigner" verify --print-certs "$1" | sed -n 's/^Signer #1 certificate SHA-256 digest: //p'
    }
    digest=$(signer "$app")
    [[ "$digest" =~ ^[0-9a-fA-F]{64}$ && "$digest" == "$(signer probe.apk)" ]] || {
      echo "The instrumentation must use the exact debug certificate of the tested APK" >&2
      exit 1
    }
    ;;
  run)
    adb shell pm path "$target" | grep -q '^package:'
    adb install -r -t "$out/probe.apk"
    python3 -B tests/native/mobile-downloads.py android timeout 100 adb shell am instrument -w \
      "$fixture/.BrowserTransfers" | tee .test-output/android-transfers.txt
    grep -F 'result=transfers-verified' .test-output/android-transfers.txt
    grep -F 'INSTRUMENTATION_CODE: -1' .test-output/android-transfers.txt
    timeout 90 adb shell am instrument -w "$fixture/.BrowserProxy" | tee .test-output/android-browser-proxy.txt
    grep -F 'result=browser-proxy-verified' .test-output/android-browser-proxy.txt
    grep -F 'INSTRUMENTATION_CODE: -1' .test-output/android-browser-proxy.txt
    mkdir -p .test-output/quest
    python3 -B tests/native/mobile-downloads.py android-movie timeout 110 adb shell am instrument -w "$fixture/dev.mediamanager.playback.HeadsetHandoff" \
      | tee .test-output/quest/android-headset-handoff.txt
    grep -F 'result=headset-handoff-verified' .test-output/quest/android-headset-handoff.txt
    grep -F 'INSTRUMENTATION_CODE: -1' .test-output/quest/android-headset-handoff.txt
    if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
      echo 'Verified the installed WebView proxy, loopback authentication boundary and direct/system changes.' >> "$GITHUB_STEP_SUMMARY"
      echo 'Verified two private headset launches, process separation, the paused return clocks and WebView continuity in the installed APK.' >> "$GITHUB_STEP_SUMMARY"
    fi
    ;;
  *) echo "Expected build or run" >&2; exit 2 ;;
esac
