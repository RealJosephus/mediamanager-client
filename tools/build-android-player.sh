#!/usr/bin/env bash
set -euo pipefail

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
jq -s 'add' "$root/apps/tauri/native-sources.json" "$root/apps/tauri/android-sources.json" > "$prefix/share/android-sources.json"
while read -r name repository revision; do
  source_dir="$work/$name"
  if [[ ! -d "$source_dir/.git" ]]; then
    git init -q "$source_dir"
    git -C "$source_dir" remote add origin "https://github.com/$repository.git"
  fi
  if [[ $(git -C "$source_dir" rev-parse --verify HEAD 2>/dev/null || true) != "$revision" ]]; then
    git -C "$source_dir" fetch -q --depth 1 origin "$revision"
    git -C "$source_dir" checkout -q --detach FETCH_HEAD
  fi
  [[ $(git -C "$source_dir" rev-parse HEAD) == "$revision" ]]
  if [[ -f "$source_dir/.gitmodules" && ( "$name" == libplacebo || "$name" == freetype ) ]]; then
    git -C "$source_dir" submodule update --init --recursive --depth 1
  fi
  mkdir -p "$prefix/share/licenses/$name"
  find "$source_dir" -maxdepth 1 -type f \( -iname 'copying*' -o -iname 'license*' -o -iname 'copyright*' \) \
    -exec cp {} "$prefix/share/licenses/$name/" \;
done < <(jq -r 'to_entries[] | [.key,.value.repository,.value.commit] | @tsv' "$prefix/share/android-sources.json")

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
asm=enabled
if [[ "$arch" == arm ]]; then asm=disabled; fi
build_meson libass -Dauto_features=disabled -Drequire-system-font-provider=false -Dasm="$asm"
build_meson dav1d -Denable_tools=false -Denable_tests=false
build_meson rubberband -Dauto_features=disabled -Dfft=builtin -Dresampler=builtin
build_meson libplacebo -Ddemos=false -Dauto_features=disabled -Dopengl=enabled -Dgl-proc-addr=enabled -Ddovi=enabled -Dlibdovi=enabled
bash "$tools_dir/build-android-ffmpeg.sh" "$work" "$abi" --with-player-libraries
git -C "$work/mpv" apply "$tools_dir/patches/mpv-android-resize.patch"
build_meson mpv -Dauto_features=disabled -Dgpl=true -Dlibmpv=true -Dcplayer=false -Dgl=enabled -Degl-android=enabled \
  -Daudiotrack=enabled -Daaudio=enabled -Dandroid-media-ndk=enabled -Drubberband=enabled
for feature in EGL_ANDROID ANDROID_MEDIA_NDK AUDIOTRACK AAUDIO RUBBERBAND; do
  grep -Fx "#define HAVE_$feature 1" "$build/mpv/config.h"
done
pkg-config --modversion mpv libplacebo libass fribidi freetype2 harfbuzz dovi dav1d rubberband libavcodec
