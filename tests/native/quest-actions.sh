#!/usr/bin/env bash
set -euo pipefail

work=$1
mkdir -p "$work/source" "$work/config/monado"
export XDG_RUNTIME_DIR="$work/runtime" XDG_CONFIG_HOME="$work/config"
mkdir -m 700 -p "$XDG_RUNTIME_DIR"
export XR_RUNTIME_JSON
XR_RUNTIME_JSON=$(dpkg -L libopenxr1-monado | awk '/\/openxr_monado\.json$/ {print; exit}')
test -f "$XR_RUNTIME_JSON"
version=$(dpkg-query -W -f='${source:Upstream-Version}' monado-service)
test "$version" = '21.0.0+git2905.e26a272c1~dfsg1'
archive="https://archive.ubuntu.com/ubuntu/pool/universe/m/monado/monado_${version}.orig.tar.xz"
curl -fsSL --retry 3 "$archive" -o "$work/driver.tar.xz"
echo "404fd16332bcf4766c53a3c66fdc746e6d9840dc065d8b9e185218e84539bc26  $work/driver.tar.xz" | sha256sum -c -
tar -xf "$work/driver.tar.xz" -C "$work/source" src/xrt/include/xrt src/xrt/auxiliary/util/u_logging.h \
  src/xrt/drivers/remote/r_interface.h
sdk=apps/tauri/quest/sources.json
curl -fsSL --retry 3 "$(jq -er .archive "$sdk")" -o "$work/openxr.aar"
echo "$(jq -er .sha256 "$sdk")  $work/openxr.aar" | sha256sum -c -
unzip -q "$work/openxr.aar" 'prefab/modules/headers/include/*' -d "$work/headers"
cc -std=c17 -Wall -Wextra -Werror -Iapps/tauri/quest -I"$work/headers/prefab/modules/headers/include" \
  apps/tauri/quest/actions.c apps/tauri/quest/space.c apps/tauri/quest/layers.c tests/native/quest-tracking.c \
  -lopenxr_loader -lm -o "$work/tracking"
"$work/tracking"
cc -std=c17 -D_POSIX_C_SOURCE=200809L -Wall -Wextra -Werror -Iapps/tauri/quest -I"$work/headers/prefab/modules/headers/include" \
  -I"$work/source/src/xrt/include" -I"$work/source/src/xrt/drivers" -I"$work/source/src/xrt/auxiliary" \
  apps/tauri/quest/actions.c apps/tauri/quest/space.c apps/tauri/quest/layers.c tests/native/quest-actions.c \
  tests/native/quest-stereo.c tests/native/quest-compositor.c apps/tauri/quest/color-space.c apps/tauri/quest/compute.c \
  -lopenxr_loader -lvulkan -lX11 -lm -o "$work/actions"
echo '{"active":"remote","remote":{"version":0,"port":4242}}' > "$XDG_CONFIG_HOME/monado/config_v0.json"
export XRT_COMPOSITOR_FORCE_XCB=1
mkfifo "$work/service.in"
exec 3<>"$work/service.in"
monado-service <&3 > "$work/service.log" 2>&1 &
service=$!
trap 'kill "$service" 2>/dev/null || true; wait "$service" || true; tail -n 40 "$work/service.log"' EXIT
for _ in {1..100}; do
  kill -0 "$service"
  if [[ -n $(find "$XDG_RUNTIME_DIR" -type s -print -quit) ]]; then break; fi
  sleep 0.1
done
export MM_MONADO_CAPTURE="$work/frames"
mkdir -p "$MM_MONADO_CAPTURE"
echo 'degrees,swapped,eye,width,height,moviePixels,wrongEyePixels,captionPixels,controlPixels,movieX,captionX,captionY,controlY,matched' > "$MM_MONADO_CAPTURE/eyes.csv"
status=0
timeout 45 "$work/actions" || status=$?
shopt -s nullglob
frames=("$MM_MONADO_CAPTURE"/*.ppm)
for frame in "${frames[@]}"; do
  ffmpeg -loglevel error -nostdin -y -i "$frame" -threads 1 -frames:v 1 "${frame%.ppm}.png"
done
if [[ "$status" != 0 ]]; then exit "$status"; fi
test "${#frames[@]}" = 10
test "$(wc -l < "$MM_MONADO_CAPTURE/eyes.csv")" = 21
