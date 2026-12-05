#!/usr/bin/env bash
set -euo pipefail

work="$PWD/.test-input/ios-native"
simulator=$(cat "$work/simulator-id")
suite=${1:-SurfaceTests}
case "$suite" in
  SurfaceTests) receipt=.test-output/VideoSurface.xcresult ;;
  TauriPlayerTests)
    receipt=.test-output/MobilePlayer.xcresult
    xcrun simctl install "$simulator" "${MM_IOS_APP:?Build the Tauri app first}"
    container=$(xcrun simctl get_app_container "$simulator" dev.mediamanager.client data)
    mkdir -p "$container/Documents"
    ffmpeg -loglevel error -y -f lavfi -i 'color=lime:s=128x72:r=4:d=30' -f lavfi -i 'color=magenta:s=128x72:r=4:d=30' \
      -filter_complex 'concat=n=2:v=1:a=0' -threads 1 -c:v ffv1 -fflags +bitexact -map_metadata -1 "$container/Documents/MediaManager Colors.mkv"
    shasum -a 256 "$container/Documents/MediaManager Colors.mkv"
    xcrun simctl launch "$simulator" dev.mediamanager.client
    ;;
  *) echo "Unknown iOS test suite: $suite" >&2; exit 2 ;;
esac
xcodebuild test-without-building -project tests/native/ios/VideoSurface.xcodeproj -scheme SurfaceTests \
  -destination "id=$simulator" -derivedDataPath "$work/xcode" -parallel-testing-enabled NO \
  -test-timeouts-enabled YES -default-test-execution-time-allowance 120 -maximum-test-execution-time-allowance 180 \
  "-only-testing:SurfaceTests/$suite" -resultBundlePath "$receipt"
