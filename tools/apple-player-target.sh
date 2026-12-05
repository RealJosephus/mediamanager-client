#!/usr/bin/env bash
# Source this file with the SDK name before configuring an Apple playback build.
case "${1:-}" in
  iphoneos|iphonesimulator)
    deployment=15.0; apple_system=iOS; apple_os=ios; rust_target=aarch64-apple-ios
    slice=ios-arm64; macho_platform=IOS ;;
  appletvos|appletvsimulator)
    deployment=16.4; apple_system=tvOS; apple_os=tvos; rust_target=aarch64-apple-tvos
    slice=tvos-arm64_arm64e; macho_platform=TVOS ;;
  *) echo "Unsupported Apple playback SDK: ${1:-}" >&2; return 2 ;;
esac
triple="arm64-apple-$apple_os$deployment"
if [[ "$1" == *simulator ]]; then
  triple+=-simulator
  rust_target+=-sim
  slice="$apple_os-arm64_x86_64-simulator"
  macho_platform+=SIMULATOR
fi
