#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${MM_RELEASE_EVIDENCE:-} ]]; then source "$(dirname "$0")/release/trace.sh"; fi

work=$(cd "$1" && pwd)
abi=$2
tools_dir=$(cd "$(dirname "$0")" && pwd)
root=$(dirname "$tools_dir")
source "$tools_dir/android-toolchain.sh"
export PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig" PKG_CONFIG_PATH=
mkdir -p "$prefix/lib" "$prefix/share/licenses" "$work/build-$abi-player"
build="$work/build-$abi-player"
cross="$build/android.ini"
cat > "$cross" <<EOF
[binaries]
c = '$compiler'
cpp = '$compiler++'
ar = 'llvm-ar'
strip = 'llvm-strip'
pkg-config = 'pkg-config'
[properties]
needs_exe_wrapper = true
pkg_config_libdir = '$PKG_CONFIG_LIBDIR'
[built-in options]
c_link_args = ['$page_flags', '-Wl,-rpath-link,$prefix/lib']
cpp_link_args = ['$page_flags', '-Wl,-rpath-link,$prefix/lib']
[host_machine]
system = 'android'
cpu_family = '$arch'
cpu = '$cpu'
endian = 'little'
EOF

# Fetch exact source revisions. libplacebo's GL generator and headers are pinned submodules.
jq -s --arg abi "$abi" 'add | if $abi == "armeabi-v7a" then del(.edge264mvc) else . end' \
  "$root/apps/tauri/native-sources.json" "$root/apps/tauri/codec-dependencies.json" \
  "$root/apps/tauri/android/codec-dependencies.json" > "$prefix/share/android-sources.json"
bash "$tools_dir/fetch-codec-sources.sh" "$work" "$prefix/share/android-sources.json" "$prefix/share/licenses"

# Use Android's shared C++ runtime for all of the C++ libraries in the process.
sys_triple=$triple
if [[ "$abi" == armeabi-v7a ]]; then sys_triple=arm-linux-androideabi; fi
cp "$toolchain/sysroot/usr/lib/$sys_triple/libc++_shared.so" "$prefix/lib/"
cp "$ndk/NOTICE" "$prefix/share/licenses/android-ndk-NOTICE"
rustup target add "$rust_target"
linker="CARGO_TARGET_${rust_target^^}_LINKER"
env "${linker//-/_}=$compiler" cargo cinstall --release --locked --target "$rust_target" --library-type staticlib \
  --manifest-path "$work/libdovi/dolby_vision/Cargo.toml" --features capi --prefix "$prefix" --libdir "$prefix/lib"

build_meson() {
  local name=$1
  shift
  meson setup "$build/$name" "$work/$name" --cross-file "$cross" --prefix "$prefix" --libdir lib \
    --buildtype release --default-library shared --wrap-mode nodownload "$@"
  meson compile -C "$build/$name" -j "${BUILD_JOBS:-4}"
  meson install -C "$build/$name"
}
build_meson freetype -Dharfbuzz=disabled -Dauto_features=disabled -Dzlib=internal
build_meson fribidi -Ddocs=false -Dbin=false -Dtests=false
build_meson harfbuzz -Dauto_features=disabled -Dfreetype=enabled -Dtests=disabled -Dutilities=disabled
apply_patch() {
  local repo=$1 patch=$2
  if ! git -C "$repo" apply --reverse --check "$patch" 2>/dev/null; then
    git -C "$repo" apply "$patch"
  fi
}

asm=enabled
if [[ "$arch" == arm ]]; then asm=disabled; fi
apply_patch "$work/libass" "$tools_dir/patches/libass-android-fonts.patch"
build_meson libass -Dauto_features=disabled -Drequire-system-font-provider=false -Dasm="$asm"
build_meson dav1d -Denable_tools=false -Denable_tests=false
build_meson rubberband -Dauto_features=disabled -Dfft=builtin -Dresampler=builtin
apply_patch "$work/libplacebo" "$tools_dir/patches/libplacebo-android-gamut-lut.patch"
build_meson libplacebo -Ddemos=false -Dauto_features=disabled -Dopengl=enabled -Dgl-proc-addr=enabled -Ddovi=enabled -Dlibdovi=enabled
cmake -S "$work/mbedtls" -B "$build/mbedtls" -G Ninja \
  -DCMAKE_TOOLCHAIN_FILE="$ndk/build/cmake/android.toolchain.cmake" -DANDROID_ABI="$abi" -DANDROID_PLATFORM="android-${ANDROID_API:-23}" \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DCMAKE_INSTALL_PREFIX="$prefix" -DCMAKE_INSTALL_LIBDIR=lib \
  -DENABLE_PROGRAMS=OFF -DENABLE_TESTING=OFF -DUSE_STATIC_MBEDTLS_LIBRARY=ON -DUSE_SHARED_MBEDTLS_LIBRARY=OFF
cmake --build "$build/mbedtls" --parallel "${BUILD_JOBS:-4}"
cmake --install "$build/mbedtls"
cmake -S "$work/libxml2" -B "$build/libxml2" -G Ninja \
  -DCMAKE_TOOLCHAIN_FILE="$ndk/build/cmake/android.toolchain.cmake" -DANDROID_ABI="$abi" -DANDROID_PLATFORM="android-${ANDROID_API:-23}" \
  -DCMAKE_INSTALL_PREFIX="$prefix" -DCMAKE_INSTALL_LIBDIR=lib -DCMAKE_BUILD_TYPE=Release -DCMAKE_POSITION_INDEPENDENT_CODE=ON \
  -DBUILD_SHARED_LIBS=OFF -DLIBXML2_WITH_ICONV=OFF -DLIBXML2_WITH_MODULES=OFF -DLIBXML2_WITH_PROGRAMS=OFF \
  -DLIBXML2_WITH_TESTS=OFF -DLIBXML2_WITH_ZLIB=OFF -DCMAKE_C_VISIBILITY_PRESET=hidden
cmake --build "$build/libxml2" --parallel "${BUILD_JOBS:-4}"
cmake --install "$build/libxml2"
if [[ "$abi" != armeabi-v7a ]]; then
  apply_patch "$work/edge264mvc" "$tools_dir/patches/edge264mvc-android-allocation.patch"
fi
bash "$tools_dir/build-android-ffmpeg.sh" "$work" "$abi" --with-player-libraries
apply_patch "$work/mpv" "$tools_dir/patches/mpv-android-resize.patch"
apply_patch "$work/mpv" "$tools_dir/patches/mpv-android-iec61937.patch"
apply_patch "$work/mpv" "$tools_dir/patches/mpv-android-subtitle-overlay.patch"
apply_patch "$work/mpv" "$tools_dir/patches/mpv-android-spatial-gpu.patch"
apply_patch "$work/mpv" "$tools_dir/patches/mpv-spherical-projection.patch"
apply_patch "$work/mpv" "$tools_dir/patches/mpv-multiview.patch"
apply_patch "$work/mpv" "$tools_dir/patches/mpv-android-mvc.patch"
cp "$root/apps/tauri/android/native/mvc_probe.h" "$work/mpv/demux/"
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
cp "$root/apps/tauri/playback/multiview/"stereo_pair.{c,h} "$work/mpv/video/decode/"
cp "$root/apps/tauri/android/native/subtitle_overlay."{c,h} "$work/mpv/video/out/"
build_meson mpv -Dauto_features=disabled -Dgpl=true -Dlibmpv=true -Dcplayer=false -Dgl=enabled -Degl-android=enabled \
  -Daudiotrack=enabled -Daaudio=enabled -Dandroid-media-ndk=enabled -Drubberband=enabled
for feature in EGL_ANDROID ANDROID_MEDIA_NDK AUDIOTRACK AAUDIO RUBBERBAND; do
  grep -Fx "#define HAVE_$feature 1" "$build/mpv/config.h"
done
pkg-config --modversion mpv libplacebo libass fribidi freetype2 harfbuzz dovi dav1d rubberband libavcodec
