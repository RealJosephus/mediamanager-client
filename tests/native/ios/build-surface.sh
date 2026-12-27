#!/usr/bin/env bash
set -euo pipefail

prefix=$(cd "$1" && pwd)
work="$PWD/.test-input/ios-native"
mkdir -p "$work/licenses" .test-output
cp -R "$prefix/share/licenses/." "$work/licenses/"
ffmpeg -loglevel error -y -f lavfi -i color=magenta:size=128x72:rate=4 -t 1 -an -c:v libx264 -threads 1 \
  -pix_fmt yuv420p -g 1 -flags:v +bitexact -fflags +bitexact -map_metadata -1 "$work/frame.mp4"
ffmpeg -loglevel error -y -f lavfi -i 'color=lime:s=128x72:r=8:d=1' -f lavfi -i 'color=blue:s=128x72:r=8:d=2' \
  -filter_complex 'concat=n=2:v=1:a=0' -threads 1 -c:v ffv1 -fflags +bitexact -map_metadata -1 "$work/movie.mkv"
cat > "$work/sample.ass" <<'ASS'
[Script Info]
ScriptType: v4.00+
PlayResX: 128
PlayResY: 72
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,sans-serif,16,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:14.00,Default,,0,0,0,,{\an7\pos(16,20)\bord0\shad0\1c&HFFFFFF&\p1}m 0 0 l 32 0 32 32 0 32
ASS
ffmpeg -loglevel error -y -f lavfi -i 'color=lime:s=128x72:r=8:d=2' -f lavfi -i 'color=blue:s=128x72:r=8:d=2' \
  -f lavfi -i 'color=red:s=128x72:r=8:d=10' -f lavfi -i sine=sample_rate=48000:duration=14 -i "$work/sample.ass" \
  -filter_complex 'concat=n=3:v=1:a=0[v]' -map '[v]' -map 3:a -map 4:s -threads 1 -c:v libx264 -pix_fmt yuv420p -g 8 \
  -c:a flac -c:s ass -disposition:s:0 0 -fflags +bitexact -map_metadata -1 "$work/timeline.mkv"
ffmpeg -loglevel error -y -i "$work/timeline.mkv" -map 0 -threads 1 -c:v ffv1 -pix_fmt yuv420p10le -g 1 \
  -c:a copy -c:s copy -disposition:s:0 0 -fflags +bitexact -map_metadata -1 "$work/software.mkv"
# Both Xcode builds copy the same resources, including the VideoToolbox-only host.
python3 -B apps/tauri/playback/mask/catalog.py packages/plugins "$work/VideoMasks"
bash tests/native/foreground-mask-movie.sh ffmpeg "$work/portrait.mp4"
shasum -a 256 "$work/frame.mp4" "$work/movie.mkv" "$work/timeline.mkv" "$work/software.mkv" "$work/portrait.mp4" "$work/VideoMasks/catalog.json"
export PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig" PKG_CONFIG_PATH=
packages=(libavformat libavcodec libavutil)
settings=()
extra=
if [[ -f "$prefix/lib/libmediamanager_ios.a" ]]; then
  packages=(mpv "${packages[@]}")
  extra="-L\"$prefix/lib\" -lmediamanager_ios -lobjc -framework CFNetwork -framework Security"
  settings=('SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) MM_LIBMPV' 'GCC_PREPROCESSOR_DEFINITIONS=$(inherited) MM_LIBMPV=1')
fi
printf 'HEADER_SEARCH_PATHS = $(inherited) "%s/include" "%s/apps/tauri/mobile/ios/Bridge"\nOTHER_LDFLAGS = $(inherited) %s %s\n' \
  "$prefix" "$PWD" "$extra" "$(pkg-config --static --libs "${packages[@]}")" > "$work/FFmpeg.xcconfig"
xcodegen generate --spec tests/native/ios/project.yml
runtime=$(xcrun simctl list runtimes -j | jq -er '
  [.runtimes[] | select(.isAvailable and (.identifier | contains(".iOS-")))] |
  sort_by(.version | split(".") | map(tonumber)) | last.identifier')
type=$(xcrun simctl list devices available -j | jq -er --arg runtime "$runtime" '
  [.devices[$runtime][] | select(.isAvailable and (.name | startswith("iPhone")))] | first.deviceTypeIdentifier')
simulator=$(xcrun simctl create "MediaManager Native" "$type" "$runtime")
echo "$simulator" > "$work/simulator-id"
if [[ -n ${GITHUB_ENV:-} ]]; then echo "MM_SIMULATOR=$simulator" >> "$GITHUB_ENV"; fi
xcrun simctl bootstatus "$simulator" -b
open -a "$(xcode-select -p)/Applications/Simulator.app" --args -CurrentDeviceUDID "$simulator"
xcodebuild build-for-testing -project tests/native/ios/VideoSurface.xcodeproj -scheme SurfaceTests \
  -destination "id=$simulator" -derivedDataPath "$work/xcode" ${settings[@]+"${settings[@]}"}
host_app="$work/xcode/Build/Products/Debug-iphonesimulator/SurfaceHost.app"
for key in UIFileSharingEnabled LSSupportsOpeningDocumentsInPlace; do
  test "$(plutil -extract "$key" raw -expect bool "$host_app/Info.plist")" = true
done
xcrun simctl install "$simulator" "$host_app"
container=$(xcrun simctl get_app_container "$simulator" dev.mediamanager.tests.SurfaceHost data)
SIMCTL_CHILD_MEDIAMANAGER_MPV_LOG="$container/Library/Caches/movie.log" \
  xcrun simctl launch --stdout="$PWD/.test-output/ios-host.stdout" --stderr="$PWD/.test-output/ios-host.stderr" \
  "$simulator" dev.mediamanager.tests.SurfaceHost
for ((attempt=0; attempt<60; attempt++)); do
  if [[ -f "$container/Documents/surface-ready" ]]; then
    if [[ -f "$prefix/lib/libmediamanager_ios.a" ]]; then test -s "$container/Documents/MediaManager Colors.mkv"; fi
    echo "WKWebView received the fixture controls on $runtime"
    exit 0
  fi
  sleep 1
done
echo "The native host did not finish loading its WKWebView controls" >&2
exit 1
