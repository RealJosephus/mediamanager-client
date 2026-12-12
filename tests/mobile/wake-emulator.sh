#!/usr/bin/env bash
set -euo pipefail

# sys.boot_completed can precede the TV window manager, input and package
# services. Only retry this idempotent setup, never playback or UI assertions.
until adb wait-for-device &&
  adb shell input keyevent KEYCODE_WAKEUP &&
  adb shell wm dismiss-keyguard &&
  adb shell pm path android | grep -q '^package:'; do
  echo 'Waiting for the emulator window, input and package services' >&2
  sleep 2
done
