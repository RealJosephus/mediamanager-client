#!/usr/bin/env bash
set -euo pipefail
root=$(pwd)
out="$root/.test-output/tvos"
mkdir -p "$out"
runtime=$(xcrun simctl list runtimes -j | jq -er '[.runtimes[] | select(.isAvailable and (.identifier | contains(".tvOS-")))] | sort_by(.version | split(".") | map(tonumber)) | last.identifier')
type=$(xcrun simctl list devicetypes -j | jq -er '[.devicetypes[] | select(.name | contains("Apple TV 4K") and contains("1080p"))] | last.identifier')
device=$(xcrun simctl create "MediaManager Television" "$type" "$runtime")
xcrun simctl bootstatus "$device" -b
trap 'xcrun simctl shutdown "$device" || true' EXIT
test -s apps/tv/ios/MediaManager-Licenses.txt
(cd apps/tv/ios && pod install)
xcodebuild -workspace apps/tv/ios/MediaManager.xcworkspace -scheme MediaManager -configuration Release \
  -destination "id=$device" -derivedDataPath "$out/build" CODE_SIGNING_ALLOWED=NO build > "$out/build.log" || { tail -n 100 "$out/build.log"; exit 1; }
app="$out/build/Build/Products/Release-appletvsimulator/MediaManager.app"
node tests/tv/verify-bytecode.mjs "$app/main.jsbundle"
grep -q 'GNU GENERAL PUBLIC LICENSE' "$app/MediaManager-Licenses.txt"
grep -q 'ios-sources.json' "$app/MediaManager-Licenses.txt"
cmp apps/tv/ios/MediaManager-Licenses.txt "$app/MediaManager-Licenses.txt"
xcrun simctl install "$device" "$app"
data=$(xcrun simctl get_app_container "$device" dev.mediamanager.tv data)
python3 tests/tv/fixtures.py "$data/Library/Caches/mediamanager-photos"
command -v ffmpeg || brew install ffmpeg
bash tests/tv/video-fixture.sh "$data/Library/Caches/mediamanager-videos"
xcodegen generate --spec tests/tv/ios/project.yml
xcodebuild -project tests/tv/ios/TelevisionTests.xcodeproj -scheme FocusTests -destination "id=$device" \
  -derivedDataPath "$out/tests" -parallel-testing-enabled NO -resultBundlePath "$out/focus.xcresult" test
