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
decode() { adb shell env "LD_LIBRARY_PATH=$remote" "$remote/ffmpeg" -nostdin -v info -y "$@"; }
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

ndk_bin="$ANDROID_NDK_ROOT/toolchains/llvm/prebuilt/linux-x86_64/bin"
"$ndk_bin/x86_64-linux-android23-clang" -Wall -Wextra -Werror "$script_dir/mpv-playback.c" \
  -I"$prefix/include" -L"$prefix/lib" -Wl,-rpath-link,"$prefix/lib" -lmpv -o android-mpv
adb push android-mpv "$remote/android-mpv"
adb shell chmod 755 "$remote/android-mpv"
adb shell env "LD_LIBRARY_PATH=$remote" "$remote/android-mpv" "$remote/sample.mkv"
