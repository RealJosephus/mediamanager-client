#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/release/trace.sh"; fi

work=$1
patches=$(cd "$(dirname "$0")/patches" && pwd)
upstream=288527dffbc6d3e63cce147fc7b520c64a791603
patch="$work/mpvkit-moltenvk.patch"
patch_sha=6f3625c0179f9b5665ab8b8b0d3c01a01e6ea0e67ad3e0e32b24a924c6804c07
if [[ ! -f "$patch" ]] || ! echo "$patch_sha  $patch" | shasum -a 256 -c - >/dev/null 2>&1; then
  rm -f "$patch.part"
  curl --fail --location --retry 3 "https://raw.githubusercontent.com/mpvkit/MPVKit/$upstream/Sources/BuildScripts/patch/libmpv/0001-player-add-moltenvk-context.patch" -o "$patch.part"
  echo "$patch_sha  $patch.part" | shasum -a 256 -c -
  mv -f "$patch.part" "$patch"
fi
echo "$patch_sha  $patch" | shasum -a 256 -c -
if ! git -C "$work/mpv" apply --reverse --check --ignore-space-change "$patch" 2>/dev/null; then
  git -C "$work/mpv" apply --ignore-space-change "$patch"
fi
if ! git -C "$work/mpv" apply --reverse --check "$patches/mpv-moltenvk-resize.patch" 2>/dev/null; then
  git -C "$work/mpv" apply "$patches/mpv-moltenvk-resize.patch"
fi
