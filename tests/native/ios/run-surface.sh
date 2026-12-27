#!/usr/bin/env bash
set -euo pipefail

work="$PWD/.test-input/ios-native"
simulator=$(cat "$work/simulator-id")
suite=${1:-SurfaceTests}
case "$suite" in
  SurfaceTests) receipt=.test-output/VideoSurface.xcresult; bundle=dev.mediamanager.tests.SurfaceHost; process=SurfaceHost ;;
  TauriPlayerTests)
    receipt=.test-output/MobilePlayer.xcresult
    bundle=dev.mediamanager.client
    process=MediaManager
    xcrun simctl install "$simulator" "${MM_IOS_APP:?Build the Tauri app first}"
    container=$(xcrun simctl get_app_container "$simulator" dev.mediamanager.client data)
    mkdir -p "$container/Documents"
    ffmpeg -loglevel error -y -f lavfi -i 'color=lime:s=128x72:r=4:d=30' -f lavfi -i 'color=magenta:s=128x72:r=4:d=30' \
      -filter_complex 'concat=n=2:v=1:a=0' -threads 1 -c:v ffv1 -fflags +bitexact -map_metadata -1 "$work/tauri-video.mkv"
    python3 tests/native/track-fixture.py ffmpeg "$container/Documents/MediaManager Colors.mkv" "$work/tauri-video.mkv"
    shasum -a 256 "$container/Documents/MediaManager Colors.mkv"
    SIMCTL_CHILD_MEDIAMANAGER_MPV_LOG="$container/Library/Caches/movie.log" xcrun simctl launch "$simulator" "$bundle"
    ;;
  *) echo "Unknown iOS test suite: $suite" >&2; exit 2 ;;
esac
status=0
fixture=()
if [[ "$suite" == SurfaceTests ]]; then
  fixture=(python3 -B tests/native/ios/web-proxy.py ios python3 -B tests/native/mobile-downloads.py ios)
fi
${fixture[@]+"${fixture[@]}"} xcodebuild test-without-building -project tests/native/ios/VideoSurface.xcodeproj -scheme SurfaceTests \
  -destination "id=$simulator" -derivedDataPath "$work/xcode" -parallel-testing-enabled NO \
  -test-timeouts-enabled YES -default-test-execution-time-allowance 120 -maximum-test-execution-time-allowance 180 \
  "-only-testing:SurfaceTests/$suite" -resultBundlePath "$receipt" || status=$?
container=$(xcrun simctl get_app_container "$simulator" "$bundle" data)
if [[ -f "$container/Library/Caches/movie.log" ]]; then cp "$container/Library/Caches/movie.log" ".test-output/$suite-mpv.log"; fi
if [[ -f "$container/Library/Caches/timeline.log" ]]; then cp "$container/Library/Caches/timeline.log" ".test-output/$suite-timeline-mpv.log"; fi
if [[ $status != 0 ]]; then
  # Capture the renderer and UIKit during this suite, before the next build rotates the unified logs.
  xcrun simctl spawn "$simulator" log show --last 4m --style compact --predicate "process == '$process'" \
    > ".test-output/$suite-process.log" || true
  pid=$(pgrep -n -x "$process" || true)
  if [[ -n $pid ]]; then sample "$pid" 1 -file ".test-output/$suite-stacks.txt" || true; fi
  if [[ -f ".test-output/$suite-mpv.log" ]]; then tail -n 60 ".test-output/$suite-mpv.log"; fi
fi
exit "$status"
