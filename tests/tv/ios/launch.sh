#!/usr/bin/env bash
set -euo pipefail
root=$(pwd)
out="$root/.test-output/tvos"
mkdir -p "$out"
runtime=$(xcrun simctl list runtimes -j | jq -er '[.runtimes[] | select(.isAvailable and (.identifier | contains(".tvOS-")))] | sort_by(.version | split(".") | map(tonumber)) | last.identifier')
type=$(xcrun simctl list devicetypes -j | jq -er '[.devicetypes[] | select(.name | contains("Apple TV 4K") and contains("1080p"))] | last.identifier')
device=$(xcrun simctl create "MediaManager Television" "$type" "$runtime")
xcrun simctl bootstatus "$device" -b
cleanup() {
  xcrun simctl spawn "$device" log show --style compact --last 1h \
    --predicate 'subsystem == "dev.mediamanager.tv" AND category == "NetworkPreferences"' || true
  for pid in "${browser_pid:-}" "${fixture_pid:-}" "${cache_pid:-}"; do
    if [[ -n $pid ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  done
  xcrun simctl shutdown "$device" || true
  xcrun simctl delete "$device" || true
}
trap cleanup EXIT
test -s apps/tv/ios/MediaManager-Licenses.txt
(cd apps/tv/ios && pod install)
xcodebuild -workspace apps/tv/ios/MediaManager.xcworkspace -scheme MediaManager -configuration Release \
  -destination "id=$device" -showBuildSettings -json > "$out/settings.json"
python3 - "$out/settings.json" <<'PY'
import json
import shlex
import sys
from pathlib import Path
app = next(item["buildSettings"] for item in json.loads(Path(sys.argv[1]).read_text()) if item["target"] == "MediaManager")
bridge = Path("apps/tauri/mobile/ios/Bridge").resolve()
assert str(bridge) in shlex.split(app["SWIFT_INCLUDE_PATHS"]) and (bridge / "module.modulemap").is_file(), app["SWIFT_INCLUDE_PATHS"]
flags = json.loads(Path("apps/tv/ios/PlaybackLinkFlags.json").read_text())
assert set(app["ARCHS"].split()) == set(flags["ARCHS[sdk=appletvsimulator*]"].split()), app["ARCHS"]
assert "-lmediamanager_ios" in shlex.split(app["OTHER_LDFLAGS"]), app["OTHER_LDFLAGS"]
print("Release app sees the playback module and native architectures", app["ARCHS"])
PY
# Use the simulator's ad hoc identity so the app has its own default
# Keychain access group when it restores network preferences on launch.
xcodebuild -workspace apps/tv/ios/MediaManager.xcworkspace -scheme MediaManager -configuration Release \
  -destination "id=$device" -derivedDataPath "$out/build" CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=- build > "$out/build.log" || { tail -n 100 "$out/build.log"; exit 1; }
app="$out/build/Build/Products/Release-appletvsimulator/MediaManager.app"
codesign --verify "$app"
plutil -extract UIBackgroundModes json -o - "$app/Info.plist" | jq -e 'index("audio") != null'
node tests/tv/verify-bytecode.mjs "$app/main.jsbundle"
diff -r apps/tv/modules/media-player/apple/VideoMasks "$app/VideoMasks"
cmp apps/tv/modules/rule-files/apple/Rules.html "$(find "$app" -path '*/TVRuleFiles.bundle/Rules.html' -print -quit)"
grep -q 'GNU GENERAL PUBLIC LICENSE' "$app/MediaManager-Licenses.txt"
grep -q 'ios-sources.json' "$app/MediaManager-Licenses.txt"
cmp apps/tv/ios/MediaManager-Licenses.txt "$app/MediaManager-Licenses.txt"
xcrun simctl install "$device" "$app"
data=$(xcrun simctl get_app_container "$device" dev.mediamanager.tv data)
python3 tests/tv/fixtures.py "$data/Library/Caches/mediamanager-photos"
command -v ffmpeg || brew install ffmpeg
command -v 7zz || command -v 7z || brew install sevenzip
bash tests/tv/video-fixture.sh "$data/Library/Caches/mediamanager-videos"
ffmpeg -loglevel error -y -i "$data/Library/Caches/mediamanager-videos/Television colors.mkv" \
  -map 0 -threads 1 -c:v ffv1 -pix_fmt yuv420p10le -g 1 -c:a copy -c:s copy \
  "$data/Library/Caches/mediamanager-videos/Video samples.mkv"
bash tests/tv/network-media.sh "$out/media" "$data/Library/Caches/mediamanager-videos/Television colors.mkv"
mkdir -p "$out/network"
: > "$out/network/port"
node tests/tv/library-fixture.mjs "$data/Library/Caches/mediamanager-videos/Television colors.mkv" "$out/network" "$out/media" &
fixture_pid=$!
for _ in {1..100}; do
  [[ -s "$out/network/port" ]] && break
  kill -0 "$fixture_pid"
  sleep 0.1
done
test -s "$out/network/port"
cp "$out/network/port" "$out/tv-access-port.txt"
library_db="$data/Library/Caches/mediamanager-library.sqlite3"
node tests/tv/seed-library.mjs "$library_db" "http://127.0.0.1:$(cat "$out/network/port")/library"
tls=$(mktemp -d "${RUNNER_TEMP:-$TMPDIR}/tv-tls.XXXXXXXX")
bash tests/tv/ios/cache-certificates.sh "$device" "$tls"
: > "$out/tv-cache-port.txt"
node tests/tv/ios/cache-fixture.mjs "$tls" "$out/tv-cache-port.txt" "$data/Library/Caches/mediamanager-photos/Photo 001.png" "$out/media/books/layout.pdf" &
cache_pid=$!
for _ in {1..100}; do
  [[ -s "$out/tv-cache-port.txt" ]] && break
  kill -0 "$cache_pid"
  sleep 0.1
done
test -s "$out/tv-cache-port.txt"
xcodegen generate --spec tests/tv/ios/project.yml
pnpm exec playwright install --only-shell chromium
rules=$(mktemp -d "$out/rule-files.XXXXXXXX")
node tests/tv/ios/rule-browser.mjs "$(dirname "$data")" "$rules" &
browser_pid=$!
signed_test=FocusTests/FocusTests/testSignedDirectoryPlaybackAcrossHome
access_test=FocusTests/FocusTests/testFreshServerAccess
xcodebuild -project tests/tv/ios/TelevisionTests.xcodeproj -scheme FocusTests -destination "id=$device" \
  -derivedDataPath "$out/tests" -parallel-testing-enabled NO -resultBundlePath "$out/focus.xcresult" \
  -skip-testing:"$signed_test" -skip-testing:"$access_test" test
test -s "$rules/rules.json"
wait "$browser_pid"
unset browser_pid
node tests/tv/verify-library.mjs "$out/network/requests.jsonl" "$library_db"
node tests/tv/reader/verify.mjs "$out/network/requests.jsonl"

# Install the identical release binary in a clean simulator container for
# the directory-only account. Keep the primary account's login assertions
# and original home layout independent of this second test.
xcrun simctl uninstall "$device" dev.mediamanager.tv
xcrun simctl install "$device" "$app"
data=$(xcrun simctl get_app_container "$device" dev.mediamanager.tv data)
mkdir -p "$data/Library/Caches"
library_db="$data/Library/Caches/mediamanager-library.sqlite3"
node tests/tv/seed-library.mjs "$library_db" "http://127.0.0.1:$(cat "$out/network/port")/library/directory" directory
xcodebuild -project tests/tv/ios/TelevisionTests.xcodeproj -scheme FocusTests -destination "id=$device" \
  -derivedDataPath "$out/tests" -parallel-testing-enabled NO -resultBundlePath "$out/signed.xcresult" \
  -only-testing:"$signed_test" test
node tests/tv/verify-signed-directory.mjs "$out/network/requests.jsonl" "$library_db"

# Start without a seeded account. Keep the primary and directory checks
# separate so their request totals cannot absorb a duplicate sign-in.
xcrun simctl uninstall "$device" dev.mediamanager.tv
xcrun simctl install "$device" "$app"
data=$(xcrun simctl get_app_container "$device" dev.mediamanager.tv data)
library_db="$data/Library/Caches/mediamanager-library.sqlite3"
test ! -e "$library_db"
offset=$(wc -l < "$out/network/requests.jsonl")
xcodebuild -project tests/tv/ios/TelevisionTests.xcodeproj -scheme FocusTests -destination "id=$device" \
  -derivedDataPath "$out/tests" -parallel-testing-enabled NO -resultBundlePath "$out/access.xcresult" \
  -only-testing:"$access_test" test
node tests/tv/verify-access.mjs "$out/network/requests.jsonl" "$library_db" "$offset"
