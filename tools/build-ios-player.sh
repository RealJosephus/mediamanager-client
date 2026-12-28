#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/release/trace.sh"; fi

work=$(cd "$1" && pwd)
sdk=$2
tools_dir=$(cd "$(dirname "$0")" && pwd)
root=$(dirname "$tools_dir")
source "$tools_dir/apple-player-target.sh" "$sdk"
prefix="$work/install/$sdk"
build="$work/build-$sdk-player"
sdkroot=$(xcrun --sdk "$sdk" --show-sdk-path)
jobs=$(sysctl -n hw.logicalcpu)
mkdir -p "$build" "$prefix"/{include,lib/pkgconfig,share/licenses}
export PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig" PKG_CONFIG_PATH=

apple="$root/apps/tauri/apple-sources.json"
manifest="$prefix/share/ios-sources.json"
jq -s 'add' "$root/apps/tauri/native-sources.json" "$root/apps/tauri/codec-dependencies.json" "$apple" > "$manifest"
jq 'del(.moltenvk)' "$manifest" > "$build/git-sources.json"
bash "$tools_dir/fetch-codec-sources.sh" "$work" "$build/git-sources.json" "$prefix/share/licenses"

archive="$work/MoltenVK-all.tar"
moltenvk_sha=$(jq -r '.moltenvk.sha256' "$apple")
if [[ ! -f "$archive" ]] || ! echo "$moltenvk_sha  $archive" | shasum -a 256 -c - >/dev/null 2>&1; then
  partial="$archive.part"
  rm -f "$partial"
  curl --fail --location --retry 3 "$(jq -r '.moltenvk.archive' "$apple")" -o "$partial"
  echo "$moltenvk_sha  $partial" | shasum -a 256 -c -
  mv -f "$partial" "$archive"
fi
echo "$moltenvk_sha  $archive" | shasum -a 256 -c -
library="MoltenVK/MoltenVK/static/MoltenVK.xcframework/$slice/libMoltenVK.a"
tar -xf "$archive" -C "$build" "$library" MoltenVK/MoltenVK/include MoltenVK/LICENSE
if [[ "$slice" == *_* ]]; then
  xcrun lipo "$build/$library" -thin arm64 -output "$prefix/lib/libMoltenVK.a"
else
  cp "$build/$library" "$prefix/lib/"
fi
cp -R "$build/MoltenVK/MoltenVK/include/." "$prefix/include/"
mkdir -p "$prefix/share/licenses/moltenvk"
cp "$build/MoltenVK/LICENSE" "$prefix/share/licenses/moltenvk/"
header_version=$(awk '/^#define VK_HEADER_VERSION [0-9]+$/ { print $3 }' "$prefix/include/vulkan/vulkan_core.h")
test -n "$header_version"
cat > "$prefix/lib/pkgconfig/vulkan.pc" <<EOF
Name: Vulkan
Description: Vulkan through MoltenVK for $sdk
Version: 1.4.$header_version
Cflags: -I$prefix/include
Libs: -L$prefix/lib -lMoltenVK
Libs.private: -lc++ -framework Metal -framework Foundation -framework QuartzCore -framework CoreGraphics -framework IOSurface -framework UIKit
EOF

cmake -S "$work/shaderc" -B "$build/shaderc" -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_SYSTEM_NAME="$apple_system" -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_SYSROOT="$sdkroot" \
  -DCMAKE_OSX_DEPLOYMENT_TARGET="$deployment" -DCMAKE_TRY_COMPILE_TARGET_TYPE=STATIC_LIBRARY \
  -DSHADERC_SKIP_TESTS=ON -DSHADERC_SKIP_EXECUTABLES=ON -DSHADERC_SKIP_EXAMPLES=ON -DSPIRV_SKIP_EXECUTABLES=ON \
  -DENABLE_GLSLANG_BINARIES:BOOL=OFF
grep -Fx 'ENABLE_GLSLANG_BINARIES:BOOL=OFF' "$build/shaderc/CMakeCache.txt"
cmake --build "$build/shaderc" --target shaderc_combined --parallel "$jobs"
cp "$build/shaderc/libshaderc/libshaderc_combined.a" "$prefix/lib/"
cp -R "$work/shaderc/libshaderc/include/shaderc" "$prefix/include/"
cat > "$prefix/lib/pkgconfig/shaderc.pc" <<EOF
Name: shaderc
Description: Statically linked GLSL to SPIR-V compiler
Version: 2025.5
Cflags: -I$prefix/include
Libs: -L$prefix/lib -lshaderc_combined
Libs.private: -lc++
EOF

cross="$build/apple.ini"
cat > "$cross" <<EOF
[constants]
target = ['-target', '$triple', '-isysroot', '$sdkroot']
compile = target + ['-I$prefix/include']
link = target + ['-L$prefix/lib']
[binaries]
c = '$(xcrun --find clang)'
cpp = '$(xcrun --find clang++)'
objc = '$(xcrun --find clang)'
objcpp = '$(xcrun --find clang++)'
ar = '$(xcrun --find ar)'
strip = '$(xcrun --find strip)'
pkg-config = 'pkg-config'
[properties]
needs_exe_wrapper = true
pkg_config_libdir = '$PKG_CONFIG_LIBDIR'
[built-in options]
c_args = compile
cpp_args = compile
objc_args = compile
objcpp_args = compile
c_link_args = link
cpp_link_args = link
objc_link_args = link
objcpp_link_args = link
prefer_static = true
[host_machine]
system = 'darwin'
subsystem = '$apple_os'
cpu_family = 'aarch64'
cpu = 'arm64'
endian = 'little'
EOF
rustup target add "$rust_target"
SDKROOT="$sdkroot" cargo cinstall --release --locked --target "$rust_target" --library-type staticlib \
  --manifest-path "$work/libdovi/dolby_vision/Cargo.toml" --features capi --prefix "$prefix" --libdir "$prefix/lib"
build_meson() {
  local name=$1
  shift
  meson setup "$build/$name" "$work/$name" --cross-file "$cross" --prefix "$prefix" --libdir lib \
    --buildtype release --default-library static --wrap-mode nodownload "$@"
  meson compile -C "$build/$name" -j "$jobs"
  meson install -C "$build/$name"
}
build_meson freetype -Dharfbuzz=disabled -Dauto_features=disabled -Dzlib=internal
build_meson fribidi -Ddocs=false -Dbin=false -Dtests=false
build_meson harfbuzz -Dauto_features=disabled -Dfreetype=enabled -Dtests=disabled -Dutilities=disabled
build_meson libass -Dauto_features=disabled -Dcoretext=enabled -Dasm=enabled
apply_patch() {
  local repo=$1 patch=$2
  if ! git -C "$repo" apply --reverse --check "$patch" 2>/dev/null; then
    git -C "$repo" apply "$patch"
  fi
}

build_meson dav1d -Denable_tools=false -Denable_tests=false
apply_patch "$work/rubberband" "$tools_dir/patches/rubberband-apple-size-type.patch"
build_meson rubberband -Dauto_features=disabled -Dfft=builtin -Dresampler=builtin
apply_patch "$work/libplacebo" "$tools_dir/patches/libplacebo-moltenvk-image-copy.patch"
build_meson libplacebo -Ddemos=false -Dauto_features=disabled -Dvulkan=enabled -Dvk-proc-addr=enabled \
  -Dshaderc=enabled -Ddovi=enabled -Dlibdovi=enabled
cmake -S "$work/libxml2" -B "$build/libxml2" -G Ninja \
  -DCMAKE_SYSTEM_NAME="$apple_system" -DCMAKE_OSX_ARCHITECTURES=arm64 -DCMAKE_OSX_SYSROOT="$sdkroot" \
  -DCMAKE_OSX_DEPLOYMENT_TARGET="$deployment" -DCMAKE_TRY_COMPILE_TARGET_TYPE=STATIC_LIBRARY \
  -DCMAKE_INSTALL_PREFIX="$prefix" -DCMAKE_INSTALL_LIBDIR=lib -DCMAKE_BUILD_TYPE=Release -DCMAKE_POSITION_INDEPENDENT_CODE=ON \
  -DBUILD_SHARED_LIBS=OFF -DLIBXML2_WITH_ICONV=OFF -DLIBXML2_WITH_MODULES=OFF -DLIBXML2_WITH_PROGRAMS=OFF \
  -DLIBXML2_WITH_TESTS=OFF -DLIBXML2_WITH_ZLIB=OFF -DCMAKE_C_VISIBILITY_PRESET=hidden
cmake --build "$build/libxml2" --parallel "$jobs"
cmake --install "$build/libxml2"
bash "$tools_dir/build-ios-ffmpeg.sh" "$work" "$sdk" --with-player-libraries
bash "$tools_dir/patch-mpv-moltenvk.sh" "$work"
apply_patch "$work/mpv" "$tools_dir/patches/mpv-ios-audio-session.patch"
apply_patch "$work/mpv" "$tools_dir/patches/mpv-apple-sample-output.patch"
apply_patch "$work/mpv" "$tools_dir/patches/mpv-mkv-subtitle-seek.patch"
apply_patch "$work/mpv" "$tools_dir/patches/mpv-paused-audio.patch"
apply_patch "$work/mpv" "$tools_dir/patches/mpv-file-track-selection.patch"
apply_patch "$work/mpv" "$tools_dir/patches/mpv-playback-filter-probes.patch"
apply_patch "$work/mpv" "$tools_dir/patches/mpv-foreground-mask.patch"
apply_patch "$work/mpv" "$tools_dir/patches/mpv-timeline-preview.patch"
apply_patch "$work/mpv" "$tools_dir/patches/mpv-subtitle-layout.patch"
apply_patch "$work/mpv" "$tools_dir/patches/mpv-broadcast.patch"
python3 "$root/packages/broadcast-subtitles/prepare.py" "$work"
cp "$root/packages/subtitle-layout/"{layout.c,layout.h,mpv_layout.c,mpv_layout.h} "$work/mpv/sub/"
cp "$root/apps/tauri/playback/mask/"mask-{config.h,player.c,player.h,gpu.c,gpu.h,vo.c,vo.h} "$work/mpv/video/out/"
cp "$root/apps/tauri/playback/preview/"{mm-timeline.h,timeline-cache.inc} "$work/mpv/demux/"
cp "$root/apps/tauri/playback/preview/"{timeline-player.c,timeline-block.h,timeline-decode.c,timeline-decode.h} "$work/mpv/player/"
cp "$root/apps/tauri/ios/"{vo_avsamplebuffer.m,ImageSample.h} "$root/apps/tauri/playback/apple/SamplePixels.h" "$work/mpv/video/out/"
build_meson mpv -Dauto_features=disabled -Dgpl=true -Dlibmpv=true -Dcplayer=false -Dgl=disabled \
  -Dvulkan=enabled -Dmoltenvk=enabled -Dvideotoolbox-pl=enabled -Daudiounit=enabled -Drubberband=enabled
for feature in VULKAN MOLTENVK AVSAMPLEBUFFER VIDEOTOOLBOX_PL AUDIOUNIT RUBBERBAND; do
  grep -Fx "#define HAVE_$feature 1" "$build/mpv/config.h"
done
grep -Fx '#define HAVE_GL 0' "$build/mpv/config.h"
grep -Fq 'video/out/vo_avsamplebuffer.m' "$build/mpv/compile_commands.json"
pkg-config --modversion mpv libplacebo libass fribidi freetype2 harfbuzz dovi dav1d rubberband libavcodec
xcrun lipo "$prefix/lib/libmpv.a" -verify_arch arm64
shasum -a 256 "$work/mpv/video/out/"{vo_avsamplebuffer.m,ImageSample.h,SamplePixels.h} "$prefix/lib/libmpv.a"
