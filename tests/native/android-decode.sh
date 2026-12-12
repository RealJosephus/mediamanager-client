#!/usr/bin/env bash
set -euo pipefail

prefix=$(cd "$1" && pwd)
out=$(cd "$2" && pwd)
script_dir=$(cd "$(dirname "$0")" && pwd)
remote=/data/local/tmp/mediamanager-codecs
test "$(adb shell getconf PAGE_SIZE | tr -d '\r')" = 16384
adb shell getprop ro.build.fingerprint
adb shell mkdir -p "$remote"
adb push "$prefix/bin/ffmpeg" "$prefix"/lib/*.so "$remote/"
adb shell chmod 755 "$remote/ffmpeg"
cd "$out"
ffmpeg -v error -f lavfi -i 'testsrc2=size=128x72:rate=8' -f lavfi -i 'sine=frequency=480:sample_rate=48000' \
  -t 1 -c:v libx264 -profile:v baseline -pix_fmt yuv420p -bf 0 -threads 1 -c:a flac -fflags +bitexact -y android.mkv
adb push android.mkv "$remote/sample.mkv"
ffmpeg -v error -i android.mkv -map 0:v:0 -pix_fmt yuv420p -f rawvideo -y reference.yuv
ffmpeg -v error -i android.mkv -map 0:a:0 -f s16le -y reference.pcm
decode() {
  local status=0
  adb shell env "LD_LIBRARY_PATH=$remote" "$remote/ffmpeg" -nostdin -v info -y "$@" || status=$?
  if (( status != 0 )); then
    adb logcat -b crash -d > android-codec-crash.log
    cat android-codec-crash.log
  fi
  return "$status"
}
decode -c:v h264 -i "$remote/sample.mkv" -map 0:v:0 -pix_fmt yuv420p -f rawvideo "$remote/software.yuv"
decode -i "$remote/sample.mkv" -map 0:a:0 -f s16le "$remote/decoded.pcm"
adb pull "$remote/software.yuv" software.yuv
adb pull "$remote/decoded.pcm" decoded.pcm
cmp reference.pcm decoded.pcm
cmp reference.yuv software.yuv
decode -c:v h264_mediacodec -ndk_codec 1 -i "$remote/sample.mkv" -map 0:v:0 -pix_fmt yuv420p -f rawvideo "$remote/platform.yuv"
adb pull "$remote/platform.yuv" platform.yuv
# Keep the encoded samples identical and change only their declared color characteristics.
for color in 'bt709 bt709 bt709 1 1 1' 'bt2020 bt2020nc bt2020-10 9 9 14' \
             'bt2020 bt2020nc smpte2084 9 9 16' 'bt2020 bt2020nc arib-std-b67 9 9 18'; do
  read -r primaries matrix transfer primary_id matrix_id transfer_id <<< "$color"
  ffmpeg -v error -i android.mkv -map 0:v:0 -c copy \
    -bsf:v "h264_metadata=colour_primaries=$primary_id:transfer_characteristics=$transfer_id:matrix_coefficients=$matrix_id:video_full_range_flag=0" \
    -color_primaries "$primaries" -colorspace "$matrix" -color_trc "$transfer" -color_range tv -y tagged.mkv
  adb push tagged.mkv "$remote/tagged.mkv"
  decode -c:v h264_mediacodec -ndk_codec 1 -i "$remote/tagged.mkv" -frames:v 1 -vf showinfo -f null - 2>&1 | tee tagged.log
  grep -E "color_range:tv.*color_space:$matrix.*color_primaries:$primaries.*color_trc:$transfer" tagged.log
done
# A single access unit forces the decoder to process its initial format notification
# and final output while the caller is already draining.
ffmpeg -v error -i android.mkv -map 0:v:0 -frames:v 1 -c:v copy -y single.mkv
adb push single.mkv "$remote/single.mkv"
head -c $((128 * 72 * 3 / 2)) platform.yuv > first.yuv
for pass in 1 2 3; do
  decode -c:v h264_mediacodec -ndk_codec 1 -i "$remote/single.mkv" -map 0:v:0 -pix_fmt yuv420p -f rawvideo "$remote/single.yuv"
  adb pull "$remote/single.yuv" single.yuv
  cmp first.yuv single.yuv
done
sha256sum android.mkv reference.yuv software.yuv platform.yuv reference.pcm decoded.pcm
python3 - <<'PY'
import math
from pathlib import Path
reference = Path("reference.yuv").read_bytes()
platform = Path("platform.yuv").read_bytes()
assert len(reference) == len(platform) == 128 * 72 * 3 // 2 * 8, (len(reference), len(platform))
assert Path("decoded.pcm").stat().st_size == 48000 * 2
mse = sum((x - y) ** 2 for x, y in zip(reference, platform)) / len(reference)
psnr = 10 * math.log10(255 ** 2 / mse) if mse else math.inf
print(f"Android NDK MediaCodec presented 8 decoded pictures, PSNR {psnr:.2f} dB")
assert psnr > 40
PY

cc -std=c17 -Wall -Wextra -Werror -I"$script_dir/../../apps/tauri/android/native" \
  "$script_dir/android-mvc-probe.c" -o mvc-probe
./mvc-probe
python3 "$script_dir/android-mvc.py" stereo.mkv stereo.ssif reordered.ssif
adb push stereo.mkv "$remote/stereo.mkv"
adb push stereo.ssif "$remote/stereo.ssif"
adb push reordered.ssif "$remote/reordered.ssif"
decode -c:v h264_mvc -i "$remote/stereo.mkv" -map 0:v:0 -fps_mode passthrough -pix_fmt yuv420p -f rawvideo "$remote/stereo.yuv"
adb pull "$remote/stereo.yuv" stereo.yuv
decode -c:v h264_mvc -i "$remote/stereo.ssif" -map 0:v:0 -fps_mode passthrough -pix_fmt yuv420p -f rawvideo "$remote/transport.yuv"
adb pull "$remote/transport.yuv" transport.yuv
cmp stereo.yuv transport.yuv
# Split each independently ordered PES into several packets during demuxing,
# exactly as happens for full-size pictures exceeding the normal packet cap.
decode -max_packet_size 4096 -c:v h264_mvc -i "$remote/reordered.ssif" -map 0:v:0 -fps_mode passthrough -pix_fmt yuv420p -f rawvideo "$remote/reordered.yuv"
adb pull "$remote/reordered.yuv" reordered.yuv
cmp stereo.yuv reordered.yuv
python3 - <<'PY'
from pathlib import Path

def expected(i):
    left, right = ((81, 90, 240), (41, 240, 110)) if i < 8 else ((106, 202, 222), (170, 166, 16))
    data = bytearray(b"".join((bytes([l]) * w + bytes([r]) * w) * h
                              for l, r, w, h in zip(left, right, (128, 64, 64), (72, 36, 36))))
    for y in range(16):
        data[256*y:256*y+16] = bytes([24 + i*12]) * 16
        data[256*y+128:256*y+144] = bytes([30 + i*12]) * 16
    for chroma in (256 * 72, 256 * 72 + 128 * 36):
        for y in range(8):
            for eye in (0, 64):
                offset = chroma + y * 128 + eye
                data[offset:offset+8] = bytes([128]) * 8
    return data

frames = b"".join(expected(i) for i in range(16))
decoded = Path("stereo.yuv").read_bytes()
assert len(decoded) == len(frames), (len(decoded), len(frames))
assert decoded == frames, next((i, a, b) for i, (a, b) in enumerate(zip(decoded, frames)) if a != b)
print("Android MVC returned all 16 tagged stereo pairs byte-exact across MKV, SSIF and reordered split PES")
PY

ndk_bin="$ANDROID_NDK_ROOT/toolchains/llvm/prebuilt/linux-x86_64/bin"
"$ndk_bin/x86_64-linux-android23-clang" -Wall -Wextra -Werror "$script_dir/mpv-playback.c" \
  -I"$prefix/include" -L"$prefix/lib" -Wl,-rpath-link,"$prefix/lib" -lmpv -o android-mpv
adb push android-mpv "$remote/android-mpv"
adb shell chmod 755 "$remote/android-mpv"
adb shell env "LD_LIBRARY_PATH=$remote" "$remote/android-mpv" "$remote/sample.mkv"

python3 - <<'PY'
from pathlib import Path
letters = ["A", "\u6f22", "\u5b57"]
Path("font-fallback.srt").write_text("".join(
    f"{i + 1}\n00:00:0{i},000 --> 00:00:0{i},999\n{letter}\n\n"
    for i, letter in enumerate(letters)), encoding="utf-8")
PY
adb push font-fallback.srt "$remote/font-fallback.srt"
decode -f lavfi -i color=black:s=320x180:r=1:d=3 -vf "subtitles=$remote/font-fallback.srt" \
  -pix_fmt gray -f rawvideo "$remote/font-fallback.gray"
adb pull "$remote/font-fallback.gray" font-fallback.gray
python3 - <<'PY'
from pathlib import Path
data = Path("font-fallback.gray").read_bytes()
size = 320 * 180
assert len(data) == 3 * size
glyphs = [data[i:i + size] for i in range(0, len(data), size)]
assert all(max(glyph) > 160 for glyph in glyphs), "A subtitle glyph was not drawn"
assert len(set(glyphs)) == 3, "Distinct characters rendered the same glyph"
PY
