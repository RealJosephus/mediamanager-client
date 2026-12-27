#!/usr/bin/env bash
set -euo pipefail

prefix=$(cd "$1" && pwd)
out=$(cd "$2" && pwd)/surface-apk
root=$(pwd)
sdk="$ANDROID_HOME/build-tools/35.0.0"
api="$ANDROID_HOME/platforms/android-35/android.jar"
mkdir -p "$out"/{assets,classes,lib/x86_64}
python3 -B apps/tauri/playback/mask/catalog.py packages/plugins "$out/assets/VideoMasks"
bash tests/native/foreground-mask-movie.sh ffmpeg "$out/assets/tv-mask.mp4"
cp tests/native/foreground-mask-fixture.json "$out/assets/"
mkdir -p "$out/assets/quest"
cp apps/tauri/quest/shaders/* "$out/assets/quest/"
ffmpeg -v error -f lavfi -i 'color=lime:s=320x180:r=10:d=4' -f lavfi -i 'color=magenta:s=320x180:r=10:d=6' \
  -filter_complex 'concat=n=2:v=1:a=0' -threads 1 -c:v libx264 -profile:v baseline -g 10 -movflags faststart -y "$out/viewport.mp4"
node --input-type=module - "$out" <<'JS'
import { readFile, writeFile } from 'node:fs/promises';
import { rendererSource } from './apps/web/viewport-renderer.mjs';
const out = process.argv[2];
const movie = await readFile(out + '/viewport.mp4', 'base64');
await writeFile(out + '/assets/viewport.html', '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<body style="margin:0;background:black"><video style="width:100vw;height:100vh;object-fit:contain;display:block" muted playsinline src="data:video/mp4;base64,' + movie + '"></video>' +
  '<button hidden style="position:fixed;inset:0;background:red;z-index:2147483647">Controls</button><script>' +
  'const _video0123456789abcdef0123456789abcdef=' + rendererSource + ';' +
  'window.original=document.querySelector("video");' +
  'window.referenceSeek=time=>{window.ready=false;original.addEventListener("seeked",()=>{window.ready=true},{once:true});original.currentTime=time};' +
  'window.cover=()=>{original.controls=true;document.querySelector("button").hidden=false;' +
  'const track=original.addTextTrack("subtitles");track.mode="showing";track.addCue(new VTTCue(0,4,"Viewport captions"));};' +
  'original.play().then(()=>{original.pause();window.ready=true;});</script>');
JS
ffmpeg -v error -f lavfi -i 'color=lime:s=128x72:r=8:d=30' -f lavfi -i 'color=magenta:s=128x72:r=8:d=30' \
  -filter_complex 'concat=n=2:v=1:a=0' -threads 1 -c:v ffv1 -fflags +bitexact -y "$out/assets/colors.mkv"
cp /usr/share/doc/fonts-dejavu-core/copyright "$out/assets/DejaVuSans-LICENSE"
python3 - "$out/spatial-captions.ass" <<'PY'
from pathlib import Path
import sys
script = Path("tests/native/android-app/tv-captions.ass").read_text().rstrip() + "\n"
for x, glyph in zip((40, 104, 168), ("A", "\u6f22", "\u5b57")):
    script += (f"Dialogue: 1,0:00:00.00,0:01:00.00,Caption,,0,0,0,,"
               f"{{\\an7\\pos({x},68)\\fnsans-serif\\fs24}}{glyph}\n")
Path(sys.argv[1]).write_text(script, encoding="utf-8")
PY
# Mark frames at 0 and 40 seconds only on the TV seek fixture. The spatial
# test scans every movie pixel for contamination from the caption surface.
# Keep its four simultaneous ASS packets beside the matching video frames
# and omit attachments to exercise Android system fonts.
ffmpeg -v error -y -f lavfi -i 'color=lime:s=256x144:r=30:d=30' -f lavfi -i 'color=magenta:s=256x144:r=30:d=30' \
  -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=60' -i tests/native/android-app/tv-captions.ass -i "$out/spatial-captions.ass" \
  -filter_complex "concat=n=2:v=1:a=0,split[spatial][tv];[tv]drawbox=x=208:y=56:w=32:h=32:color=white:t=fill:enable='lt(n,3)+between(n,1197,1202)'[marked]" \
  -map '[marked]' -map 2:a -map 3:s -map 2:a -threads 1 -c:v libx264 -preset ultrafast \
  -profile:v baseline -bf 0 -g 30 -c:a:0 aac -c:a:1 ac3 -ac:a:1 2 -c:s ass -disposition:s:0 default -fflags +bitexact -map_metadata -1 \
  -attach /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf -metadata:s:t:0 mimetype=application/x-truetype-font \
  "$out/assets/tv-colors.mkv" \
  -map '[spatial]' -map 2:a -map 4:s -threads 1 -c:v libx264 -preset ultrafast -profile:v baseline -bf 0 -g 30 \
  -c:a aac -c:s ass -disposition:s:0 default -max_interleave_delta 0 -map_metadata -1 -fflags +bitexact "$out/assets/spatial-captions.mkv"
node tests/native/dual-subtitles.mjs "$out"
ffmpeg -v error -y -i "$out/assets/spatial-captions.mkv" -i "$out/upper.ass" -t 7 -i "$out/lower.sup" \
    -map 0:v -map 1:s -map 2:s -map 2:s -c copy "$out/assets/dual-captions.mkv"
ffprobe -v error -show_entries packet=stream_index,pts_time -of csv=p=0 "$out/assets/spatial-captions.mkv" |
  awk -F, '$1 == 0 { video = $2 }
    $1 == 2 { cues++; if ($2 < video - 0.1 || $2 > video + 0.1) {
      print "Misplaced subtitle at " $2 " beside video at " video > "/dev/stderr"; bad = 1
    } }
    END { if (cues != 5 || bad) exit 1 }'
left="color=white:s=256x256:r=12:d=4,drawbox=112:112:32:32:red:t=fill,drawbox=169:50:16:16:lime:t=fill,drawbox=112:112:32:32:magenta:t=fill:enable='gte(t,2)'"
right="color=white:s=256x256:r=12:d=4,drawbox=112:112:32:32:blue:t=fill,drawbox=169:50:16:16:yellow:t=fill,drawbox=112:112:32:32:cyan:t=fill:enable='gte(t,2)'"
ffmpeg -v error -f lavfi -i "$left" -f lavfi -i "$right" \
  -filter_complex '[0:v]split[l1][l2];[1:v]split[r1][r2];[l1][r1]hstack[sbs];[l2][r2]vstack[tab]' \
  -map '[sbs]' -threads 1 -c:v libx264 -preset ultrafast -g 12 -bf 0 -y "$out/assets/lens-sbs.mp4" \
  -map '[tab]' -threads 1 -c:v libx264 -preset ultrafast -g 12 -bf 0 -y "$out/assets/lens-tab.mp4"
ffmpeg -v error -i "$out/assets/lens-sbs.mp4" -vf 'scale=256:256,setsar=1' -threads 1 -c:v libx264 -preset ultrafast \
  -g 12 -bf 0 -y "$out/assets/lens-hsbs.mp4"
ffmpeg -v error -i "$out/assets/lens-tab.mp4" -vf 'scale=256:256,setsar=1' -threads 1 -c:v libx264 -preset ultrafast \
  -g 12 -bf 0 -y "$out/assets/lens-htab.mp4"
sha256sum "$out"/assets/lens-*.mp4
python3 tests/native/android-cube-fixtures.py "$out/assets"
(cd .test-input/hdr && sha256sum -c SHA256SUMS)
cp .test-input/hdr/headset-*.mp4 "$out/assets/"
# Use the same pinned Glass Blowing profile 5 and 8.1 fragments as the browser remux tests.
samples=https://raw.githubusercontent.com/chromium/chromium/bb103a307b5c91b9745d3e74ad5401e50c1132b9/media/test/data
for profile in 5 8-1; do
  curl -fsSL --retry 3 "$samples/glass-blowing2-dolby-vision-profile-$profile-frag.mp4" -o "$out/assets/dolby-$profile.mp4"
  ffprobe -v error -select_streams v:0 -show_entries packet=pts_time -of csv=p=0 "$out/assets/dolby-$profile.mp4" |
    awk -F, '$1 == 0.5 { first++ } $1 == 1.5 { second++ } END { exit !(NR == 120 && first == 1 && second == 1) }'
done
echo "d21fc3938a813b6ce25efe890074b23d966a5828c9a3d33de7e8591a25dd2036  $out/assets/dolby-5.mp4" | sha256sum -c -
echo "2cbedc36cf1ec2fdaaa54d26942ff93faeda4d4b2baf9fd25ee74bfebc15287e  $out/assets/dolby-8-1.mp4" | sha256sum -c -
cp .test-input/multiview/movie/spatial.mov "$out/assets/spatial.mov"
cp .test-input/multiview/movie/metadata/* "$out/assets/"
python3 tests/native/android-mvc.py "$out/assets/stereo.mkv" "$out/assets/stereo.ssif"
ffmpeg -v error -f lavfi -i 'color=red:s=256x144:r=4:d=2,drawbox=x=128:y=0:w=128:h=144:color=blue:t=fill,setsar=2/1' \
  -threads 1 -c:v libx264 -preset ultrafast -crf 12 "$out/assets/anamorphic.mp4"
ffmpeg -v error -i "$out/assets/stereo.mkv" -frames:v 16 -pix_fmt yuv420p -f rawvideo "$out/mvc-base.yuv"
test "$(stat -c %s "$out/mvc-base.yuv")" -eq $((16 * 128 * 72 * 3 / 2))
ffmpeg -v error -i "$out/assets/stereo.ssif" -map 0:v:0 -frames:v 16 -pix_fmt yuv420p -f rawvideo "$out/transport-base.yuv"
cmp "$out/mvc-base.yuv" "$out/transport-base.yuv"
bars='color=lime:s=1280x720:r=120:d=45,format=rgb24'
bars+=',drawbox=0:0:256:ih:red:t=fill,drawbox=256:0:256:ih:0x2040a0:t=fill'
bars+=',drawbox=768:0:256:ih:0x808080:t=fill,drawbox=1024:0:256:ih:blue:t=fill'
ffmpeg -v error -f lavfi -i "$bars,scale=out_color_matrix=bt709:out_range=tv,format=yuv420p" \
  -f lavfi -i 'sine=frequency=440:sample_rate=48000:duration=45' \
  -threads 2 -c:v libx264 -preset ultrafast -profile:v baseline -bf 0 -g 120 -c:a aac -fflags +bitexact \
  -colorspace bt709 -color_trc bt709 -color_primaries bt709 -color_range tv \
  -map_metadata -1 -y "$out/assets/tv-pressure.mp4"
ffmpeg -v error -i "$out/assets/tv-pressure.mp4" -frames:v 1 \
  -vf 'scale=in_color_matrix=bt709:in_range=tv:out_range=pc,format=rgb24,crop=1280:1:0:360' -f rawvideo -y "$out/pressure.rgb"
python3 - "$out/pressure.rgb" "$out/pressure-palette.json" <<'PY'
import json
import sys
from pathlib import Path
frame = Path(sys.argv[1]).read_bytes()
expected = [(255, 0, 0), (32, 64, 160), (0, 255, 0), (128, 128, 128), (0, 0, 255)]
assert len(frame) == 1280 * 3, len(frame)
samples = [list(frame[x * 3:x * 3 + 3]) for x in range(128, 1280, 256)]
assert all(max(abs(a - b) for a, b in zip(pixel, rgb)) <= 3 for pixel, rgb in zip(samples, expected)), samples
Path(sys.argv[2]).write_text(json.dumps(samples) + "\n")
print("Decoded BT.709 pressure source:", samples, flush=True)
PY
sha256sum "$out/assets/colors.mkv" "$out"/assets/tv-* "$prefix/lib/libmpv.so" "$prefix/lib/libmediamanager_android.so"
cp -L "$prefix"/lib/*.so "$out/lib/x86_64/"
bash tools/build-quest-runtime.sh .test-input/quest x86_64
openxr=".test-input/quest/openxr-$(jq -er .version apps/tauri/quest/sources.json)/prefab/modules/headers/include"
cc=("$ANDROID_NDK_ROOT/toolchains/llvm/prebuilt/linux-x86_64/bin/x86_64-linux-android33-clang"
    -std=c17 -Wall -Wextra -Werror -Iapps/tauri/quest -I"$openxr")
"${cc[@]}" tests/native/quest-layers.c \
  -L.test-input/quest/x86_64 -lmediamanager_quest -lm -Wl,--no-undefined,-z,max-page-size=16384 -o "$out/quest-layers"
"${cc[@]}" apps/tauri/quest/actions.c apps/tauri/quest/space.c apps/tauri/quest/layers.c tests/native/quest-tracking.c \
  -L.test-input/quest/x86_64 -lopenxr_loader -lm -Wl,--no-undefined,-z,max-page-size=16384 -o "$out/quest-tracking"
# These two programs exercise extension negotiation and cleanup with controlled
# OpenXR return values. The unmodified loader is tested separately in the APK.
for extension in color-space passthrough; do
  "${cc[@]}" "apps/tauri/quest/$extension.c" "tests/native/quest-$extension.c" \
    -Wl,--no-undefined,-z,max-page-size=16384 -o "$out/quest-$extension"
done
cp .test-input/quest/x86_64/*.so "$out/lib/x86_64/"
cp .test-input/quest/x86_64/LICENSE "$out/assets/OpenXR-LICENSE"
"$ANDROID_NDK_ROOT/shader-tools/linux-x86_64/glslc" --target-env=vulkan1.1 -mfmt=num packages/plugins/zipdepth/rgb.comp -o "$out/fixture-rgb.inc"
"${cc[@]}" -fPIC -shared -O2 -I"$out" tests/native/android-buffer-input.c tests/native/android-app/eye-layers.c \
  -L"$out/lib/x86_64" -lmediamanager_quest -lvulkan -landroid -llog -Wl,--no-undefined,-z,max-page-size=16384 \
  -o "$out/lib/x86_64/libzipdepth_fixture.so"
"${cc[@]}" -fPIC -shared -O2 -I"$prefix/include" tests/native/android-app/dual-subtitles.c \
  -L"$out/lib/x86_64" -lmpv -lavcodec -Wl,--no-undefined,-z,max-page-size=16384 \
  -o "$out/lib/x86_64/libdual_subtitles_fixture.so"
javac --release 8 -classpath "$api" -d "$out/classes" \
  apps/tauri/android/java/dev/mediamanager/playback/*.java apps/tauri/quest/*.java \
  tests/native/quest-projection.java tests/native/android-app/*.java
jar cf "$out/classes.jar" -C "$out/classes" .
"$sdk/d8" --min-api 23 --lib "$api" --output "$out" "$out/classes.jar"
"$sdk/aapt2" compile --dir tests/native/android-app/res -o "$out/resources.zip"
"$sdk/aapt2" link -I "$api" --manifest tests/native/android-app/AndroidManifest.xml -A "$out/assets" "$out/resources.zip" -o "$out/unsigned.apk"
cd "$out"
zip -q -0 unsigned.apk classes.dex lib/x86_64/*.so
"$sdk/zipalign" -P 16 -f 4 unsigned.apk aligned.apk
keytool -genkeypair -noprompt -keystore test.p12 -storepass android -alias test -keypass android \
  -keyalg RSA -keysize 2048 -validity 2 -dname CN=PlaybackTest
"$sdk/apksigner" sign --ks test.p12 --ks-pass pass:android --out surface.apk aligned.apk
"$sdk/zipalign" -c -P 16 4 surface.apk
if [[ ${3:-} == --build-only ]]; then exit 0; fi
controls=/data/local/tmp/quest-layers
adb shell mkdir -p "$controls"
adb push quest-layers quest-tracking quest-color-space quest-passthrough lib/x86_64/libmediamanager_quest.so lib/x86_64/libopenxr_loader.so "$controls/"
for check in quest-layers quest-tracking quest-color-space quest-passthrough; do
  adb shell chmod 755 "$controls/$check"
  adb shell env "LD_LIBRARY_PATH=$controls" "$controls/$check"
done
echo 'Verified OpenXR eye rectangles, screen adjustment and subtitle planes with the Android playback library'
echo 'Verified per-hand reconnection, focus recovery and tilted recentering with controlled OpenXR input on Android'
echo 'Verified Rec.709 selection and passthrough resource lifetime under simulated OpenXR extension responses on Android'
python3 "$root/tests/native/android_install.py" surface.apk dev.mediamanager.surfacetest
original_rotation=$(adb shell settings get system user_rotation | tr -d '\r')
original_auto=$(adb shell settings get system accelerometer_rotation | tr -d '\r')
adb logcat -b all -T 1 > "$out/device.log" 2>&1 &
logs=$!
restore_device() {
  kill "$logs" 2>/dev/null || true
  adb shell am force-stop dev.mediamanager.surfacetest
  for key in user_rotation accelerometer_rotation; do
    value=$original_rotation
    if [[ $key == accelerometer_rotation ]]; then value=$original_auto; fi
    if [[ $value == null ]]; then adb shell settings delete system "$key"; else adb shell settings put system "$key" "$value"; fi
  done
}
trap restore_device EXIT
status=0
adb logcat -c
layout_activity=dev.mediamanager.surfacetest/dev.mediamanager.playback.LayoutActivity
adb shell am start -W -n "$layout_activity"
timeout 20 bash -c 'until adb logcat -d -s MMLayouts:I | grep -F "Wrote movie layouts in process"; do sleep 0.5; done'
writer=$(adb logcat -d -s MMLayouts:I -v raw | sed -n 's/^Wrote movie layouts in process //p' | tr -d '\r' | tail -1)
[[ $writer =~ ^[0-9]+$ ]]
adb shell am force-stop dev.mediamanager.surfacetest
adb shell am start -W -n "$layout_activity" --ei writer "$writer"
timeout 20 bash -c 'until adb logcat -d -s MMLayouts:I | grep -F "Restored two separate documents"; do sleep 0.5; done' || status=1
adb shell am force-stop dev.mediamanager.surfacetest
adb logcat -c
adb shell am start -W -n dev.mediamanager.surfacetest/dev.mediamanager.playback.WebViewportActivity
timeout 70 bash -c 'until adb logcat -d -s MMViewport:I | grep -F "Protection event revoked the display"; do sleep 0.5; done' || status=1
mkdir -p "$out/../quest"
adb logcat -d -s MMViewport:I > "$out/../quest/android-web-viewport.txt"
grep -F 'Reattached the same video' "$out/../quest/android-web-viewport.txt" || status=1
grep -F 'Restored web video, controls and captions' "$out/../quest/android-web-viewport.txt" || status=1
adb logcat -d -s MMViewport:I AndroidRuntime:E chromium:W
adb shell am force-stop dev.mediamanager.surfacetest
for gpu in false true; do
  adb logcat -c
  adb shell am start -W -n dev.mediamanager.surfacetest/dev.mediamanager.playback.SpatialSubtitleActivity --ez gpu "$gpu"
  timeout 45 bash -c 'until adb logcat -d -s MMSpatialSubs:I | grep -F "Subtitle canvas cleared after release"; do sleep 1; done' || status=1
  adb logcat -d -s MMSpatialSubs:I AndroidRuntime:E
  adb exec-out run-as dev.mediamanager.surfacetest cat files/spatial-mpv.log > "$out/spatial-mpv-gpu-$gpu.log" || status=1
  adb shell am force-stop dev.mediamanager.surfacetest
  adb logcat -c
  adb shell am start -W -n dev.mediamanager.surfacetest/dev.mediamanager.playback.DualSubtitleActivity --ez gpu "$gpu"
  timeout 45 bash -c 'until adb logcat -d -s MMDualSubs:I | grep -F "Passed independent ASS and PGS visibility"; do sleep 1; done' || status=1
  adb logcat -d -s MMDualSubs:I AndroidRuntime:E | tee "$out/../quest/dual-subtitles-gpu-$gpu.log"
  adb shell am force-stop dev.mediamanager.surfacetest
done
adb logcat -c
adb shell am start -W -n dev.mediamanager.surfacetest/dev.mediamanager.playback.ProjectionActivity --ez compute true
timeout 30 bash -c 'until adb logcat -d -s MMProjection:I | grep -F "Released sampled decoder buffers"; do sleep 0.5; done' || status=1
adb logcat -d -s MMProjection:I AndroidRuntime:E
adb shell am force-stop dev.mediamanager.surfacetest
adb logcat -c
adb shell am start -W -n dev.mediamanager.surfacetest/dev.mediamanager.playback.ProjectionActivity --ez metadata true
timeout 90 bash -c 'until adb logcat -d -s MMProjection:I | grep -F "Verified all 13 container layouts"; do sleep 1; done' || status=1
adb logcat -d -s MMProjection:I AndroidRuntime:E
adb shell am force-stop dev.mediamanager.surfacetest
adb logcat -c
adb shell am start -W -n dev.mediamanager.surfacetest/dev.mediamanager.playback.ProjectionActivity --ez eyes true
timeout 90 bash -c 'until adb logcat -d -s MMProjection:I | grep -F "Verified direct stereo subimages in all four layouts and projections"; do sleep 1; done' || status=1
adb logcat -d -s MMProjection:I AndroidRuntime:E
adb shell am force-stop dev.mediamanager.surfacetest
adb logcat -c
adb shell am start -W -n dev.mediamanager.surfacetest/dev.mediamanager.playback.ProjectionActivity
timeout 100 bash -c 'until adb logcat -d -s MMProjection:I | grep -F "Stereo MVC movie released"; do sleep 1; done' || status=1
adb logcat -d -s MMProjection:I | grep -F "Stereo HEVC movie released" || status=1
adb logcat -d -s MMProjection:I | grep -F "Anamorphic stereo reaches both eye boundaries" || status=1
adb logcat -d -s MMProjection:V AndroidRuntime:E
adb shell am force-stop dev.mediamanager.surfacetest
adb logcat -c
adb shell am start -W -n dev.mediamanager.surfacetest/dev.mediamanager.playback.ProjectionActivity --ez hdr true
timeout 90 bash -c 'until adb logcat -d -s MMProjection:I | grep -F "HDR movies released"; do sleep 1; done' || status=1
adb logcat -d -s MMProjection:V AndroidRuntime:E
adb shell am force-stop dev.mediamanager.surfacetest
adb logcat -c
adb shell am start -W -n dev.mediamanager.surfacetest/dev.mediamanager.playback.ProjectionActivity --ez dolby true
timeout 120 bash -c 'until adb logcat -d -s MMProjection:I | grep -F "Dolby Vision movies released"; do sleep 1; done' || status=1
adb logcat -d -s MMProjection:V AndroidRuntime:E
adb shell am force-stop dev.mediamanager.surfacetest
/usr/bin/python3 "$root/tests/native/android-surface.py" "$out" || status=1
adb logcat -c
adb shell am start -W -n dev.mediamanager.surfacetest/.SurfaceActivity --ez headset true
timeout 45 bash -c 'until adb logcat -d -s MMHeadsetResult:I | grep -E "Paused document returned at 40 seconds: .*OpenXR -51"; do sleep 1; done' || status=1
adb shell am force-stop dev.mediamanager.surfacetest
if ! python3 "$root/tests/native/android-app/quest-stream.py" "$out/assets/stereo.ssif" "$out/assets/tv-colors.mkv" \
    "$out/../quest/android-streams.json"; then
  status=1
  for log in spatial-mpv-gpu-remote.log spatial-mpv-gpu-reopen.log; do
    adb exec-out run-as dev.mediamanager.surfacetest cat "files/$log" > "$out/$log" || true
  done
fi
exit "$status"
