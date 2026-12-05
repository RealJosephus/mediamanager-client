#!/usr/bin/env bash
set -euo pipefail

work=$1
patches=$(cd "$(dirname "$0")/patches" && pwd)
upstream=288527dffbc6d3e63cce147fc7b520c64a791603
patch="$work/mpvkit-moltenvk.patch"
curl --fail --location --retry 3 "https://raw.githubusercontent.com/mpvkit/MPVKit/$upstream/Sources/BuildScripts/patch/libmpv/0001-player-add-moltenvk-context.patch" -o "$patch"
echo "6f3625c0179f9b5665ab8b8b0d3c01a01e6ea0e67ad3e0e32b24a924c6804c07  $patch" | shasum -a 256 -c -
git -C "$work/mpv" apply --ignore-space-change "$patch"
git -C "$work/mpv" apply "$patches/mpv-moltenvk-resize.patch"
