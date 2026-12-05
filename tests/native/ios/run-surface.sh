#!/usr/bin/env bash
set -euo pipefail

work="$PWD/.test-input/ios-native"
simulator=$(cat "$work/simulator-id")
xcodebuild test-without-building -project tests/native/ios/VideoSurface.xcodeproj -scheme SurfaceTests \
  -destination "id=$simulator" -derivedDataPath "$work/xcode" -parallel-testing-enabled NO \
  -test-timeouts-enabled YES -default-test-execution-time-allowance 120 -maximum-test-execution-time-allowance 180 \
  -resultBundlePath .test-output/VideoSurface.xcresult
