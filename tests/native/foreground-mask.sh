#!/usr/bin/env bash
# Run the production graph against the independent CPU confidence fixture.
set -euo pipefail
out=$1
ffmpeg=$2
mkdir -p "$out"
fixture=tests/browser/fixtures/mask-portrait.png
"$ffmpeg" -y -loglevel error -i "$fixture" -frames:v 1 -pix_fmt rgba -f rawvideo "$out/source.rgba"
"$ffmpeg" -y -loglevel error -i tests/browser/fixtures/mask-confidence.png -frames:v 1 -pix_fmt gray -f rawvideo "$out/reference.gray"
bash tests/native/foreground-mask-movie.sh "$ffmpeg" "$out/portrait.mkv"
python3 -B tests/native/foreground-mask-catalog.py
python3 -B apps/tauri/playback/mask/catalog.py packages/plugins "$out/VideoMasks"
graph=$(python3 - "$out/VideoMasks/catalog.json" <<'PY'
import json, sys
from pathlib import Path
models = json.loads(Path(sys.argv[1]).read_bytes())
print(next(m["sha256"] for m in models if m["plugin"] == "mask-mediapipe-selfie") + ".glsl")
PY
)
cc -std=c11 -O2 -Wall -Werror -Iapps/tauri/playback/mask \
  tests/native/foreground-mask.c apps/tauri/playback/mask/mask-gpu.c \
  $(pkg-config --cflags --libs libplacebo) -lm -o "$out/check-mask"
"$out/check-mask" "$out/VideoMasks/$graph" "$out/source.rgba" "$out/reference.gray"
case "$(uname -s)" in
  Linux)
    cc -std=c11 -O2 -Wall -Werror -DMM_MASK_TEST_GLES -Iapps/tauri/playback/mask \
      tests/native/foreground-mask.c apps/tauri/playback/mask/mask-gpu.c \
      $(pkg-config --cflags --libs libplacebo egl glesv2) -lm -o "$out/check-gles-mask"
    EGL_PLATFORM=surfaceless "$out/check-gles-mask" "$out/VideoMasks/$graph" "$out/source.rgba" "$out/reference.gray"
    ;;
  MINGW*|MSYS*|UCRT*)
    for seconds in 1 3; do
      "$ffmpeg" -y -loglevel error -i "tests/native/foreground-mask-${seconds}s.png" -frames:v 1 \
        -pix_fmt gray -f rawvideo "$out/reference-${seconds}s.gray"
    done
    cc -std=c11 -O2 -Wall -Werror tests/native/foreground-mask-decoder.c tests/native/foreground-mask-swapchain.c \
      $(pkg-config --cflags --libs mpv) -ldxguid -lm -o "$out/check-decoder"
    "$out/check-decoder" "$out/portrait.mkv" "$out/VideoMasks/$graph" d3d11 d3d11va-copy d3d11va \
      "${NATIVE_MASK_IMPORT:-optional}" "$out/reference-1s.gray" "$out/reference-3s.gray"
    ;;
esac
