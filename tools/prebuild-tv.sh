#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
case ${1:-} in android|ios) platform=$1 ;; *) echo "Choose android or ios" >&2; exit 2 ;; esac
templates="$root/.test-input/tv-template"
mkdir -p "$templates"
file="$templates/expo-template-bare-minimum-58.0.37.tgz"
if [[ ! -s "$file" ]]; then npm pack expo-template-bare-minimum@58.0.37 --silent --pack-destination "$templates"; fi
node --input-type=module - "$file" <<'JS'
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
assert.equal(createHash("sha512").update(readFileSync(process.argv[2])).digest("base64"),
  "ZB4yQdpQ3nHA8vNbTIijlxYqc4dBZzayXZUIN9HQBptLShxsoP+rainjO4yaucfDwJnsFE6XasggHSuEKsnejw==");
JS
cd "$root/apps/tv"
pnpm exec expo prebuild --no-install --platform "$platform" --template "$file" --skip-dependency-update react,react-native
if [[ "$platform" == android ]]; then
  install_root=${2:-"$root/.test-input/android/install"}
  [[ "$install_root" = /* ]] || install_root="$root/$install_root"
  python3 -B "$root/apps/tauri/playback/mask/catalog.py" "$root/packages/plugins" android/app/src/main/assets/VideoMasks
  assets=android/app/src/main/assets/PlaybackLicenses
  mkdir -p "$assets"
  count=0
  for abi in arm64-v8a armeabi-v7a x86_64; do
    prefix="$install_root/$abi"
    [[ -s "$prefix/lib/libmediamanager_android.so" ]] || continue
    dest="android/app/src/main/jniLibs/$abi"
    mkdir -p "$dest"
    cp -L "$prefix"/lib/*.so "$dest/"
    cp -R "$prefix/share/licenses/." "$assets/"
    cp "$prefix/share/android-sources.json" "$assets/"
    ((count += 1))
  done
  if ((count == 0)); then echo "Build at least one Android playback ABI in $install_root" >&2; exit 1; fi
else
  python3 "$root/apps/tv/modules/book-reader/apple/stage.py" "$root/.test-input/tv-book-archive"
  install_root=${2:-"$root/.test-input/ios-player/install"}
  [[ "$install_root" = /* ]] || install_root="$root/$install_root"
  python3 -B "$root/apps/tauri/playback/mask/catalog.py" "$root/packages/plugins" modules/media-player/apple/VideoMasks
  python3 "$root/tools/stage-apple-tv.py" "$install_root" ios
  cat "$root/apps/tv/modules/book-reader/apple/Archive-LICENSE.txt" >> ios/MediaManager-Licenses.txt
fi
