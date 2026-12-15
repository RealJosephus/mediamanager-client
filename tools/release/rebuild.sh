#!/usr/bin/env bash
# Run in the restored client checkout on the original platform, with the recorded SDKs.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
restored=$(dirname "$root")
export MM_REBUILD_FROM
MM_REBUILD_FROM=$(cat "$restored/bundle-path")
target=$(jq -er .target "$MM_REBUILD_FROM/build-manifest.json")
variant=$(jq -er .variant "$MM_REBUILD_FROM/build-manifest.json")
export GIT_CONFIG_GLOBAL="$restored/offline.gitconfig" GIT_ALLOW_PROTOCOL=file CARGO_NET_OFFLINE=true
export npm_config_store_dir="$restored/pnpm-store" npm_config_cache="$restored/npm-cache" npm_config_offline=true
export EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 CI=1 GRADLE_USER_HOME="$restored/gradle"
export SOURCE_DATE_EPOCH
SOURCE_DATE_EPOCH=$(git show -s --format=%ct HEAD)
export RUNNER_TEMP="$restored/rebuild" MM_RELEASE_ROOT="$restored/rebuild/client-release"
export MM_RELEASE_EVIDENCE="$MM_RELEASE_ROOT/build" MM_RELEASE_MODULES="$MM_RELEASE_ROOT/build/vite"
mkdir -p "$MM_RELEASE_EVIDENCE"
pnpm install --offline --frozen-lockfile --store-dir "$npm_config_store_dir"
case "$target" in
  web)
    export MM_LIBMEDIA_REVISION
    MM_LIBMEDIA_REVISION=$(jq -er .sources.libmedia.commit "$MM_REBUILD_FROM/build-manifest.json")
    docker load -i "$MM_REBUILD_FROM/source/wasm-toolchain.tar.gz"
    export MM_WASM_IMAGE
    MM_WASM_IMAGE=$(jq -er .webEngine.imageId "$MM_REBUILD_FROM/build-manifest.json")
    mkdir -p "$RUNNER_TEMP/wasm"
    for flavor in baseline atomic simd 64; do
      bash tools/release/web-codecs-host.sh "$flavor" "$RUNNER_TEMP/wasm/client-wasm-$flavor"
    done
    bash tools/release/build-web.sh
    ;;
  *)
    case "$target" in
      linux|windows|macos) bash tools/release/desktop-codecs.sh "$target" .test-input/native ;;
      android*)
        bash tools/build-android-player.sh .test-input/android "$variant"
        bash tools/build-android-bridge.sh .test-input/android "$variant"
        ;;
      ios|apple-tv) bash tools/build-ios-player.sh .test-input/ios-player "$variant" ;;
    esac
    bash tools/release/build-app.sh "$target" "$variant"
    ;;
esac
cat "$MM_RELEASE_ROOT/product-path"
