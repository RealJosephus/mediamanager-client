#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
prefix=$(cd "$1" && pwd)
sdk=$2
mode=${3:-release}
case "$sdk" in
  iphoneos) target=aarch64; rust_target=aarch64-apple-ios; platform=IOS ;;
  iphonesimulator) target=aarch64-sim; rust_target=aarch64-apple-ios-sim; platform=IOSSIMULATOR ;;
  *) echo "Unsupported iOS SDK: $sdk" >&2; exit 2 ;;
esac
case "$mode" in
  debug) flags=(--debug) ;;
  release) flags=() ;;
  *) echo "Choose debug or release" >&2; exit 2 ;;
esac
cd "$root"
export IPHONEOS_DEPLOYMENT_TARGET=15.0
export PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig" PKG_CONFIG_PATH=
rustup target add "$rust_target"
rust_build="$root/.test-input/ios-player/rust"
RUSTFLAGS="-Lnative=$prefix/lib" cargo build --locked --release --manifest-path apps/tauri/Cargo.toml \
  --target "$rust_target" --target-dir "$rust_build" -p mediamanager-ios
cp "$rust_build/$rust_target/release/libmediamanager_ios.a" "$prefix/lib/"
pnpm --filter @mediamanager/web build
cd "$root/apps/tauri/mobile"
cli=(pnpm dlx @tauri-apps/cli@2.13.0)
if [[ ! -f gen/apple/project.yml ]]; then "${cli[@]}" ios init --ci --skip-targets-install; fi
licenses=gen/apple/PlaybackLicenses
mkdir -p "$licenses"
cp -R "$prefix/share/licenses/." "$licenses/"
cp "$root/LICENSE" "$licenses/MediaManager"
cp "$prefix/share/ios-sources.json" "$root/apps/web/dist/THIRD-PARTY-NOTICES.md" "$licenses/"
export MM_PLAYER_LDFLAGS="-L$prefix/lib -lmediamanager_ios $(pkg-config --static --libs mpv) -framework AVKit -framework UniformTypeIdentifiers"
ruby -ryaml -rshellwords - gen/apple/project.yml <<'RUBY'
path = ARGV.fetch(0)
project = YAML.load_file(path)
app = project.fetch('targets').values.find { |target| target['type'] == 'application' && target['platform'] == 'iOS' }
settings = app.fetch('settings').fetch('base')
settings['OTHER_LDFLAGS'] = ['$(inherited)', *Shellwords.split(ENV.fetch('MM_PLAYER_LDFLAGS'))]
files = app.fetch('sources')
files << { 'path' => 'PlaybackLicenses', 'type' => 'folder', 'buildPhase' => 'resources' } unless files.any? { |s| s.is_a?(Hash) && s['path'] == 'PlaybackLicenses' }
app.fetch('info').fetch('properties').merge!('UIFileSharingEnabled' => true, 'LSSupportsOpeningDocumentsInPlace' => true)
File.write(path, YAML.dump(project))
RUBY
xcodegen generate --spec gen/apple/project.yml
"${cli[@]}" icon "$root/apps/web/public/app-icon-512.png" --output gen/icons
catalog=$(find gen/apple/Assets.xcassets -type d -name '*.appiconset' -print -quit)
test -n "$catalog"
cp -R gen/icons/ios/. "$catalog/"
"${cli[@]}" ios build --ci --target "$target" --archive-only --no-sign ${flags[@]+"${flags[@]}"}
app=$(find gen/apple -type d -path '*.xcarchive/Products/Applications/*.app' -print -quit)
test -n "$app"
app=$(cd "$app" && pwd)
test "$(plutil -extract CFBundleIdentifier raw "$app/Info.plist")" = dev.mediamanager.client
binary=$(plutil -extract CFBundleExecutable raw "$app/Info.plist")
xcrun vtool -show-build "$app/$binary" | grep -E "platform[[:space:]]+$platform$"
for name in MediaManager ios-sources.json THIRD-PARTY-NOTICES.md; do test -s "$app/PlaybackLicenses/$name"; done
shasum -a 256 "$app/$binary"
if [[ -n ${GITHUB_ENV:-} ]]; then echo "MM_IOS_APP=$app" >> "$GITHUB_ENV"; fi
echo "$app"
