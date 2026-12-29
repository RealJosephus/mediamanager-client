#!/usr/bin/env bash
set -euo pipefail

prefix=$1
out=$2
mkdir -p "$out"
clang -fobjc-arc -mmacosx-version-min=14.4 "$(dirname "$0")/macos-sample-output.m" \
  -I"$prefix/include" -L"$prefix/lib" -Wl,-rpath,"$prefix/lib" -lmpv \
  -framework AppKit -framework QuartzCore -framework AVFoundation -framework AVKit -framework CoreMedia -framework CoreVideo \
  -o "$out/check-samples"
otool -L "$out/check-samples"
shasum -a 256 "$prefix/lib/libmpv.dylib" apps/tauri/ios/{vo_avsamplebuffer.m,ImageSample.h} \
  apps/tauri/desktop/src/picture_in_picture.m \
  apps/tauri/playback/apple/SamplePixels.h tools/patches/mpv-apple-sample-output.patch > "$out/inputs.sha256"

node tests/native/dual-subtitles.mjs "$out"
cd "$out"
printf '1\n00:00:02,000 --> 00:00:04,000\nSAMPLE\n\n' > captions.srt
for profile in ffv1-8 ffv1-10 ffv1-bgra h264; do
  encoder=ffv1
  pixels=yuv420p
  matrix=bt709
  hwdec=no
  first='color=lime:s=192x108:r=8:d=6'
  second='color=magenta:s=192x108:r=8:d=6'
  if [[ $profile == ffv1-10 ]]; then pixels=yuv420p10le; fi
  if [[ $profile == ffv1-bgra ]]; then
    pixels=bgra
    matrix=rgb
    first='color=lime@0.5:s=192x108:r=8:d=6,format=bgra'
    second='color=magenta@0.5:s=192x108:r=8:d=6,format=bgra'
  fi
  if [[ $profile == h264 ]]; then encoder=libx264; hwdec=auto-safe; fi
  "$prefix/bin/ffmpeg" -nostdin -loglevel error -y \
    -f lavfi -i "$first" -f lavfi -i "$second" \
    -f lavfi -i 'sine=frequency=480:sample_rate=48000:duration=12' -i captions.srt \
    -i upper.ass -t 7 -i lower.sup \
    -filter_complex '[0:v][1:v]concat=n=2:v=1:a=0,setsar=4/3[v]' -map '[v]' -map 2:a -map 3:s -map 4:s -map 5:s -map 5:s \
    -c:v "$encoder" -g 8 -pix_fmt "$pixels" -colorspace "$matrix" -color_trc bt709 -color_primaries bt709 \
    -threads 1 -c:a pcm_s16le -c:s copy "$profile.mkv"
  shasum -a 256 "$profile.mkv" >> inputs.sha256
  ./check-samples "$PWD/$profile.mkv" "$profile" "$hwdec" | tee "$profile.txt"
done
shasum -a 256 ./*.pgm > displayed.sha256
