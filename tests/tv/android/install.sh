#!/usr/bin/env bash
set -euo pipefail

apk=$1
package=$2
digest=$(sha256sum "$apk" | cut -d' ' -f1)
remote="/data/local/tmp/$package-$digest.apk"
trap 'timeout 5 adb shell rm -f "$remote" >/dev/null 2>&1 || true' EXIT
for attempt in 1 2 3; do
  timeout 30 adb wait-for-device
  # A transport reset can lose the final push acknowledgement after all bytes arrived.
  adb push -Z "$apk" "$remote" || echo "Checking the staged APK after an interrupted transfer" >&2
  timeout 30 adb wait-for-device
  staged=$(adb shell sha256sum "$remote" | cut -d' ' -f1) || staged=
  if [[ "$staged" == "$digest" ]]; then break; fi
  if [[ "$attempt" == 3 ]]; then
    adb shell df -h /data >&2
    echo "The emulator did not receive the complete $package APK" >&2
    exit 1
  fi
done
adb shell pm install -r "$remote" | tr -d '\r' | grep -Fx Success
adb shell pm path "$package" | grep '^package:'
