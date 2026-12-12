#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/release/trace.sh"; fi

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
pnpm --filter @mediamanager/web build
cd "$root/apps/tauri/mobile"
cli=("$root/node_modules/.bin/tauri")
if [[ ! -f gen/apple/project.yml ]]; then "${cli[@]}" ios init --ci --skip-targets-install; fi
python3 -B "$root/apps/tauri/playback/mask/catalog.py" "$root/packages/plugins" gen/apple/VideoMasks
licenses=gen/apple/PlaybackLicenses
mkdir -p "$licenses"
cp -R "$prefix/share/licenses/." "$licenses/"
cp "$root/LICENSE" "$licenses/MediaManager"
cp "$prefix/share/ios-sources.json" "$root/apps/web/dist/THIRD-PARTY-NOTICES.md" "$licenses/"
export MM_PLAYER_LDFLAGS="$(pkg-config --static --libs mpv) -framework AVKit -framework UniformTypeIdentifiers"
# Xcode starts Tauri's Cargo build in a separate environment. Persist the
# resolved arguments per Rust target alongside the generated Xcode project.
link_dir=gen/apple/playback-link
mkdir -p "$link_dir"
test -s "$prefix/lib/libmpv.a"
ruby -rshellwords -e 'puts Shellwords.split(ENV.fetch("MM_PLAYER_LDFLAGS"))' > "$link_dir/$rust_target.args"
ruby -ryaml -rshellwords - gen/apple/project.yml <<'RUBY'
path = ARGV.fetch(0)
project = YAML.load_file(path)
app = project.fetch('targets').values.find { |target| target['type'] == 'application' && target['platform'] == 'iOS' }
settings = app.fetch('settings').fetch('base')
if ENV['MM_RELEASE_EVIDENCE']
  settings['LD_GENERATE_MAP_FILE'] = 'YES'
  settings['LD_MAP_FILE_PATH'] = File.join(ENV.fetch('MM_RELEASE_EVIDENCE'), 'ios-$(CURRENT_ARCH).linkmap')
end
settings['OTHER_LDFLAGS'] = ['$(inherited)', *Shellwords.split(ENV.fetch('MM_PLAYER_LDFLAGS'))]
files = app.fetch('sources')
%w[PlaybackLicenses VideoMasks].each do |dir|
  files << { 'path' => dir, 'type' => 'folder', 'buildPhase' => 'resources' } unless files.any? { |s| s.is_a?(Hash) && s['path'] == dir }
end
info = app.fetch('info').fetch('properties')
info.merge!('UIFileSharingEnabled' => true, 'LSSupportsOpeningDocumentsInPlace' => true)
info['NSLocalNetworkUsageDescription'] = 'Connect to media servers on your local network and stream their media.'
info['NSAppTransportSecurity'] ||= {}
info['NSAppTransportSecurity'].merge!('NSAllowsLocalNetworking' => true, 'NSAllowsArbitraryLoadsInWebContent' => true)
info['UIBackgroundModes'] = Array(info['UIBackgroundModes']) | ['audio']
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
for key in UIFileSharingEnabled LSSupportsOpeningDocumentsInPlace; do
  test "$(plutil -extract "$key" raw -expect bool "$app/Info.plist")" = true
done
binary=$(plutil -extract CFBundleExecutable raw "$app/Info.plist")
plutil -extract UIBackgroundModes json -o - "$app/Info.plist" | jq -e 'index("audio") != null'
xcrun vtool -show-build "$app/$binary" | grep -E "platform[[:space:]]+$platform$"
xcrun nm -uj "$app/$binary" > "$link_dir/$rust_target.imports"
if grep -E '^_(mm_ios_player_|mpv_)' "$link_dir/$rust_target.imports"; then
  echo "The application has unresolved playback imports" >&2
  exit 1
fi
for name in MediaManager ios-sources.json THIRD-PARTY-NOTICES.md; do test -s "$app/PlaybackLicenses/$name"; done
test -s "$app/VideoMasks/catalog.json"
shasum -a 256 "$app/$binary"
if [[ -n ${GITHUB_ENV:-} ]]; then echo "MM_IOS_APP=$app" >> "$GITHUB_ENV"; fi
echo "$app"
