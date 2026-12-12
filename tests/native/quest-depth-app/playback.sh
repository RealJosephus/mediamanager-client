#!/usr/bin/env bash
set -euo pipefail

src=tests/native/quest-depth-app
out="$RUNNER_TEMP/depth-app"
sdk="$ANDROID_HOME/build-tools/35.0.0"
api="$ANDROID_HOME/platforms/android-35/android.jar"
package=dev.mediamanager.depthtest
remote=/data/local/tmp/zipdepth
mkdir -p "$out"/{classes,lib/x86_64}
cp -L .test-input/android/install/x86_64/lib/*.so .test-input/quest/x86_64/*.so "$out/lib/x86_64/"
node tools/quest-depth-plugins.mjs "$out/assets"
node --input-type=module -e '
  import { describeSpatialDepth } from "./packages/plugins/zipdepth/depth.mjs";
  console.log(JSON.stringify({pluginId: "zipdepth", ...describeSpatialDepth()}));
' > "$out/assets/descriptor.json"
javac --release 8 -classpath "$api" -d "$out/classes" \
  apps/tauri/android/java/dev/mediamanager/playback/*.java apps/tauri/quest/*.java \
  tests/native/android-app/FixtureDocuments.java "$src"/*.java
jar cf "$out/classes.jar" -C "$out/classes" .
"$sdk/d8" --min-api 29 --lib "$api" --output "$out" "$out/classes.jar"
"$sdk/aapt2" link -I "$api" --manifest "$src/AndroidManifest.xml" -A "$out/assets" -o "$out/unsigned.apk"
(
  cd "$out"
  zip -q -0 unsigned.apk classes.dex lib/x86_64/*.so
  "$sdk/zipalign" -P 16 -f 4 unsigned.apk aligned.apk
  keytool -genkeypair -noprompt -keystore test.p12 -storepass android -alias test -keypass android \
    -keyalg RSA -keysize 2048 -validity 2 -dname CN=DepthTest
  "$sdk/apksigner" sign --ks test.p12 --ks-pass pass:android --out depth.apk aligned.apk
  "$sdk/zipalign" -c -P 16 4 depth.apk
)
python3 tests/native/android_install.py "$out/depth.apk" "$package"

# Let Android fetch the publisher's archive using the shipped plugin descriptor.
# Compare the independent installation with the fixture before restarting the app.
metadata="$out/assets/spatial-depth/zipdepth/model.json"
cache="files/spatial-depth/zipdepth/default/$(sha256sum "$metadata" | cut -d' ' -f1)"
adb logcat -c
adb shell am start -W -n "$package/dev.mediamanager.playback.DepthPlaybackActivity" --ez install true
for attempt in {1..120}; do
  adb logcat -d -s MMDepthPlayback:I AndroidRuntime:E > "$out/installation.log"
  if grep -Eq 'Installed published model|Failed libmpv|FATAL EXCEPTION' "$out/installation.log"; then break; fi
  if ! adb shell pidof "$package" > /dev/null; then break; fi
  sleep 2
done
cat "$out/installation.log"
grep -Fq 'Installed published model over HTTPS' "$out/installation.log"
adb shell am force-stop "$package"
for member in graph weights; do
  name=$(jq -er ".ncnn.$member.file" "$metadata")
  expected=$(jq -er ".ncnn.$member.sha256" "$metadata")
  adb exec-out run-as "$package" cat "$cache/$name" | sha256sum | grep -Fx "$expected  -"
done
adb exec-out run-as "$package" cat "$cache/LICENSE" | cmp - "$out/assets/spatial-depth/zipdepth/LICENSE"
adb shell "run-as $package sh -c 'cat > files/sequence.mp4' < $remote/sequence.mp4"
adb pull "$remote/sequence.mp4" "$out/sequence.mp4"
# A one-scanline grating cannot survive a round trip through the smaller inference tensor.
ffmpeg -v error -i "$out/sequence.mp4" -vf "scale=1024:576:flags=lanczos,drawbox=y=32:h=32:color=gray:t=fill,geq=lum='if(between(Y,32,63),16+219*mod(Y,2),lum(X,Y))':cb='cb(X,Y)':cr='cr(X,Y)'" \
  -threads 1 -c:v libx264 -profile:v baseline -qp 12 -g 1 -bf 0 -colorspace bt709 -color_range tv "$out/large.mp4"
printf '1\n00:00:00,200 --> 00:00:00,800\nIndependent spatial caption\n\n' > "$out/timed.srt"
ffmpeg -v error -i "$out/large.mp4" -f lavfi -i "sine=f=440:r=48000:d=2" -i "$out/timed.srt" \
  -map 0:v -map 1:a -map 2:s -c:v copy -c:a pcm_s16le -ac 2 -c:s srt "$out/large.mkv"
adb push "$out/large.mkv" "$remote/large.mkv"
adb shell "run-as $package sh -c 'cat > files/large.mkv' < $remote/large.mkv"
ffmpeg -v error -stream_loop 3 -i "$out/sequence.mp4" -f lavfi -i "sine=f=660:r=48000:d=8" \
  -map 0:v -map 1:a -vf fps=25 -threads 1 -c:v libx264 -profile:v baseline -qp 12 -g 25 -bf 0 \
  -colorspace bt709 -color_range tv -c:a pcm_s16le -ac 2 -t 8 "$out/continuous.mkv"
adb push "$out/continuous.mkv" "$remote/continuous.mkv"
adb shell "run-as $package sh -c 'cat > files/continuous.mkv' < $remote/continuous.mkv"
adb logcat -c
previous=$(adb shell getprop log.tag.MMDepthSoak | tr -d '\r')
restore_log_level() { adb shell "setprop log.tag.MMDepthSoak '$previous'"; }
trap restore_log_level EXIT
adb shell setprop log.tag.MMDepthSoak DEBUG
adb shell am start -W -n "$package/dev.mediamanager.playback.DepthPlaybackActivity"
for attempt in {1..300}; do
  adb logcat -d -s MMDepthPlayback:I AndroidRuntime:E > "$out/playback.log"
  if grep -Eq 'Passed libmpv|Failed libmpv|FATAL EXCEPTION' "$out/playback.log"; then break; fi
  if ! adb shell pidof "$package" > /dev/null; then break; fi
  sleep 2
done
cat "$out/playback.log"
adb logcat -d -v raw -s MMDepthSoak:D > "$out/diagnostics.log"
tail -2 "$out/diagnostics.log"
if ! grep -Fq 'Passed libmpv stereo playback, seek and surface recreation' "$out/playback.log"; then
  adb logcat -d -b crash
  adb shell run-as "$package" tail -120 files/mpv.log
  exit 1
fi
grep -Fq 'Reopened the verified model without network access' "$out/playback.log"
adb exec-out run-as "$package" cat files/eyes.rgba > "$out/mpv.rgba"
adb exec-out run-as "$package" cat files/large.rgba > "$out/large.rgba"
adb exec-out run-as "$package" cat files/continuous.rgba > "$out/continuous.rgba"
adb exec-out run-as "$package" cat files/session.rgba > "$out/session.rgba"
adb pull "$remote/eyes.rgba" "$out/ndk.rgba"
"$RUNNER_TEMP/depth-env/bin/python" - "$out" <<'PY'
from pathlib import Path
import json
import numpy as np
import sys
out = Path(sys.argv[1])
expected, actual = ((out / filename).read_bytes() for filename in ("ndk.rgba", "mpv.rgba"))
size = 2 * 512 * 288 * 4
assert len(expected) == len(actual) == 4 * size
for i, frame in enumerate([0, 2, 0, 0]):
    reference = expected[frame * size:(frame + 1) * size]
    observed = actual[i * size:(i + 1) * size]
    assert reference == observed, f"libmpv and MediaCodec eyes differ on observation {i}, frame {frame}"
print("All four libmpv eye pairs match the direct MediaCodec renderer byte for byte")
continuous = np.fromfile(out / "continuous.rgba", dtype=np.uint8).reshape(2, 288, 2, 512, 4)
assert np.array_equal(continuous[0], continuous[1]), "Rewinding continuous playback left a previous frame in the eyes"
assert np.any(continuous[0, :, 0, :, :3] != continuous[0, :, 1, :, :3]), "The moving fixture never produced stereo"
print("Rewinding 25 fps playback restored the opening eye pair byte for byte")
assert (out / "session.rgba").read_bytes() == continuous[0].tobytes(), "Document handoff changed the eye pair"
rows = [json.loads(line) for line in (out / "diagnostics.log").read_text().splitlines() if line.startswith("{")]
assert rows and rows[0]["paused"] and rows[0]["depthPtsUs"] == rows[0]["picturePtsUs"] == 0, rows[:1]
assert rows[0]["inverseDepthHigh"] > rows[0]["inverseDepthLow"] > 0
assert len({r["sessionNs"] for r in rows}) == 1
for row in rows:
    assert row["xrFrames"] == 0 and row["interruptions"] == 0
    assert row["depthActive"] and row["plugin"] == "zipdepth" and row["hardwareDecoder"] == "mediacodec"
    assert (row["sourceWidth"], row["sourceHeight"], row["modelWidth"], row["modelHeight"]) == (512, 288, 512, 288)
    assert row["periodUs"] == 40000
    assert row["userAudioDelayUs"] == 12500 and row["userSubtitleDelayUs"] == -125000
    assert row["audioDelayUs"] == 52500 and row["subtitleDelayUs"] == -85000, row
    assert 0 <= row["thermalStatus"] <= 6 and 0 <= row["maxDepthAgeUs"] <= 80000
    assert 0 <= row["lateResults"] <= row["completed"] <= row["submitted"] <= row["captured"]
    if row["depthPtsUs"] is not None:
        assert 0 <= row["picturePtsUs"] - row["depthPtsUs"] <= 80000
moving = [r for r in rows if not r["paused"] and r["audioPtsUs"] is not None]
assert len(moving) >= 8 and moving[-1]["audioPtsUs"] - moving[0]["audioPtsUs"] > 5000000
assert moving[-1]["picturePtsUs"] > 6500000 and moving[-1]["cuts"] >= 4
print("Verified MediaStore handoff and", len(rows), "Android playback observations with zero XR frames")
large = np.fromfile(out / "large.rgba", dtype=np.uint8).reshape(3, 576, 2, 1024, 4)[..., :3].astype(np.float32)
changes = np.abs(large[0] - large[2])
print("Repeated 1024x576 RGB max, mean, changed samples:", changes.max(), changes.mean(), np.count_nonzero(changes))
for pair in large:
    for eye in range(2):
        rows = pair[34:62, eye, 64:-64].mean(axis=(1, 2))
        assert rows[::2].max() < 24 and rows[1::2].min() > 230, (eye, rows)
    assert np.mean(np.abs(pair[64:, 0] - pair[64:, 1])) > 0.255
assert np.array_equal(large[0], large[2]), "The repeated movie frame changed after the caption cleared"
print("Both 1024x576 eyes preserve single source scanlines with 512x288 depth and an independent caption layer")
PY
echo 'Verified a cold HTTPS model install and offline restart, libmpv, MediaCodec, continuous 25 fps input, backward seeks, surface recreation, timed audio, spatial captions, 1024x576 eyes and a separate immersive playback process. No XR compositor is present.' >> "$GITHUB_STEP_SUMMARY"
if [[ "${MM_EMULATOR_SOAK:-false}" == true ]]; then
  # Mux one continuous timeline. Player loops or seeks would hide lifetime and clock bugs.
  mkdir -p "$out/soak"
  ffmpeg -v error -stream_loop -1 -i "$out/continuous.mkv" -f lavfi -i "sine=f=660:r=48000:d=1824" \
    -map 0:v -map 1:a -c:v copy -c:a flac -ac 2 -t 1824 "$out/session.mkv"
  python3 "$src/soak.py" "$out/session.mkv" "$out/soak"
fi
