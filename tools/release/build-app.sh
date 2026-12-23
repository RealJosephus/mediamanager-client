#!/usr/bin/env bash
# The official build scripts create the native projects and stage their resources.
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/trace.sh"; fi
target=$1
variant=$2
root=$(pwd)
workspace="$MM_RELEASE_ROOT"
evidence="$MM_RELEASE_EVIDENCE"
packages="$workspace/packages"
mkdir -p "$packages"
web=()
case "$target" in
  linux|macos|windows)
    work="$root/.test-input/native"
    prefix="$work/install"
    pnpm --filter @mediamanager/web build
    web=(--web "$root/apps/web/dist")
    export PKG_CONFIG_PATH="$prefix/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
    export RUSTFLAGS="-Lnative=$prefix/lib"
    case "$target" in
      linux)
        export LD_LIBRARY_PATH="$prefix/lib"
        cargo build --locked --release --manifest-path apps/tauri/Cargo.toml -p mediamanager-desktop
        product="$packages/MediaManager"
        python3 -B tools/release/desktop.py linux apps/tauri/target/release/mediamanager-desktop "$prefix" "$product" "$evidence/desktop"
        ;;
      macos)
        # Leave room for relocating the install names of all non-system dylibs.
        export RUSTFLAGS="$RUSTFLAGS -Clink-arg=-Wl,-headerpad_max_install_names -Clink-arg=-Wl,-rpath,$prefix/lib"
        (cd apps/tauri/desktop && "$root/node_modules/.bin/tauri" build --ci --bundles app --config '{"bundle":{"active":true}}' -- --locked)
        product="$packages/MediaManager.app"
        python3 -B tools/release/desktop.py macos apps/tauri/target/release/bundle/macos/MediaManager.app "$prefix" "$product" "$evidence/desktop"
        ;;
      windows)
        # Import libmpv's C ABI into the production MSVC/WebView2 host.
        prefix=$(cygpath -m "$prefix")
        export RUSTFLAGS="-Lnative=$prefix/lib"
        export PATH="$prefix/bin:$PATH"
        pwsh -NoProfile -File tools/release/build-windows.ps1 "$prefix"
        product="$packages/MediaManager"
        python -B tools/release/desktop.py windows apps/tauri/target/release/mediamanager-desktop.exe "$prefix" "$product" "$evidence/desktop"
        ;;
    esac
    ;;
  android|android-quest|android-tv)
    work="$root/.test-input/android"
    prefix="$work/install/$variant"
    python3 tests/native/android-elf.py "$work" "$variant" "$ANDROID_NDK_ROOT" "$evidence/android-prefix.json"
    if [[ "$target" == android-tv ]]; then
      bash tools/prebuild-tv.sh android
      project="$root/apps/tv/android"
      (cd "$project" && bash "$root/tools/retry-gradle-download.sh" ./gradlew --no-daemon --info :app:assembleRelease "-PreactNativeArchitectures=$variant")
      web=(--web "$root/apps/tv/modules/book-reader/android/build/generated/bookAssets/reader")
      # Expo may redirect module build directories under the generated native project.
      if [[ ! -f "${web[1]}/index.html" ]]; then
        reader=$(find apps/tv -path '*/build/generated/bookAssets/reader/index.html' -print)
        test -f "$reader"
        web=(--web "$(dirname "$reader")")
      fi
    else
      bash tools/retry-gradle-download.sh bash tools/build-android-app.sh "$prefix" "$variant" release
      project="$root/apps/tauri/mobile/gen/android"
      web=(--web "$root/apps/web/dist")
    fi
    product=$(find "$project/app/build/outputs/apk" -type f -path '*/release/*.apk' -print)
    test -f "$product"
    if [[ "$target" == android-tv ]]; then
      unzip -p "$product" assets/index.android.bundle > "$workspace/android-tv.hbc"
      node tests/tv/verify-bytecode.mjs "$workspace/android-tv.hbc" | tee "$evidence/android-tv-bytecode.json"
    else
      python3 -B tools/verify-quest-apk.py "$product" "$evidence/android-manifest.xml"
    fi
    buildtools="$ANDROID_HOME/build-tools/36.0.0"
    "$buildtools/aapt2" dump badging "$product" > "$evidence/android-package.txt"
    if grep -q '^application-debuggable' "$evidence/android-package.txt"; then
      echo "Release APK has debugging enabled" >&2
      exit 1
    fi
    pages=16
    if [[ "$variant" == armeabi-v7a ]]; then pages=4; fi
    "$buildtools/zipalign" -c -P "$pages" -v 4 "$product" > "$evidence/zipalign.txt"
    if "$buildtools/apksigner" verify --verbose --print-certs "$product" > "$evidence/apk-signature.txt" 2>&1; then
      if grep -qi 'CN=Android Debug' "$evidence/apk-signature.txt"; then
        echo "Release APK uses the Android debug certificate" >&2
        exit 1
      fi
    else
      [[ "$product" == *-unsigned.apk ]] || { cat "$evidence/apk-signature.txt"; exit 1; }
    fi
    ;;
  ios|apple-tv)
    work="$root/.test-input/ios-player"
    bash tools/build-apple-bridge.sh "$work" "$variant"
    if [[ "$target" == ios ]]; then
      bash tools/build-ios-app.sh "$work/install/$variant" "$variant" release
      product=$(find apps/tauri/mobile/gen/apple -type d -path '*.xcarchive/Products/Applications/*.app')
      web=(--web "$root/apps/web/dist")
    else
      if [[ -n ${MM_REBUILD_FROM:-} ]]; then
        python3 apps/tv/modules/book-reader/apple/stage.py .test-input/tv-book-archive
        python3 -B apps/tauri/playback/mask/catalog.py packages/plugins apps/tv/modules/media-player/apple/VideoMasks
        python3 tools/stage-apple-tv.py "$work/install" apps/tv/ios
        cat apps/tv/modules/book-reader/apple/Archive-LICENSE.txt >> apps/tv/ios/MediaManager-Licenses.txt
      else
        bash tools/prebuild-tv.sh ios
        (cd apps/tv/ios && pod install)
      fi
      export SOURCEMAP_FILE="$evidence/tvos-bundle.map"
      settings=(-workspace apps/tv/ios/MediaManager.xcworkspace -scheme MediaManager -configuration Release
                -destination 'generic/platform=tvOS' -derivedDataPath "$workspace/tvos" CODE_SIGNING_ALLOWED=NO
                LD_GENERATE_MAP_FILE=YES 'LD_MAP_FILE_PATH=$(DERIVED_FILE_DIR)/$(TARGET_NAME)-$(CURRENT_ARCH).linkmap')
      xcodebuild "${settings[@]}" -showBuildSettings -json > "$evidence/tvos-settings.json"
      xcodebuild "${settings[@]}" build > "$workspace/tvos-build.log" || { tail -100 "$workspace/tvos-build.log"; exit 1; }
      map=$(find "$workspace/tvos" -name 'MediaManager-arm64.linkmap')
      test -f "$map"
      cp "$map" "$evidence/tvos-arm64.linkmap"
      product="$workspace/tvos/Build/Products/Release-appletvos/MediaManager.app"
      node tests/tv/verify-bytecode.mjs "$product/main.jsbundle" | tee "$evidence/apple-tv-bytecode.json"
    fi
    ;;
  *) exit 2 ;;
esac
test -e "$product"
if [[ -n ${MM_REBUILD_FROM:-} ]]; then
  printf '%s\n' "$product" > "$workspace/product-path"
  exit 0
fi
python -B tools/release/package.py "$target" "$variant" --product "$product" --work "$work" \
  --evidence "$evidence" --store "$npm_config_store_dir" --cache "$workspace/source-cache" \
  --out "$workspace/release" ${web[@]+"${web[@]}"}
if [[ "$target" == android-quest ]]; then
  python -B tests/native/quest-depth-soak.py --check-build --apk "$product" \
    --release-manifest "$workspace/release/build-manifest.json"
fi
