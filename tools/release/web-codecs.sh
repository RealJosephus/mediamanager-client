#!/usr/bin/env bash
# Inside engine.json's Emscripten image. All sibling directories are immutable source checkouts.
# Never link a static archive from libmedia's upstream binary cache.
set -eo pipefail
variant=$1
case "$variant" in
  baseline) suffix=; args=(0 0 0); cflags='-mno-bulk-memory -mno-sign-ext'; cpu=wasm32 ;;
  atomic) suffix=-atomic; args=(0 1 0); cflags='-pthread -mbulk-memory'; cpu=wasm32 ;;
  simd) suffix=-simd; args=(1 1 0); cflags='-pthread -mbulk-memory -msimd128'; cpu=wasm32 ;;
  64) suffix=-64; args=(1 1 1); cflags='-sMEMORY64=1 -Wno-error=experimental -pthread -mbulk-memory -msimd128'; cpu=wasm64 ;;
  *) exit 2 ;;
esac
export EMSDK=/emsdk LIBMEDIA_DIST=/work/output BUILD_JOBS=4
source "$EMSDK/emsdk_env.sh"
cd /work/libmedia
test ! -e lib
mkdir -p lib /work/build /work/output /work/config
export CFLAGS="-O3 -fPIC $cflags" CXXFLAGS="-O3 -fPIC $cflags" LDFLAGS="$cflags"
# The upstream wrapper looks up baseline headers and per-variant archives by these names.
lib=$PWD/lib
for dep in dav1d libvpx speex zlib ffmpeg; do
  mkdir -p "$lib/$dep$suffix"
  if [[ -n "$suffix" ]]; then ln -s "$dep$suffix" "$lib/$dep"; fi
done
if [[ "$variant" == baseline ]]; then
  # Emscripten supplies single-threaded pthread stubs without the Wasm threads feature.
  # Avoid Meson's implicit -pthread, which requires sign extension and bulk memory.
  python3 - <<'PY'
import difflib
from pathlib import Path

file = Path('/work/dav1d/meson.build')
original = file.read_text()
dependency = "    thread_dependency = dependency('threads')"
if original.count(dependency) != 1:
    raise ValueError('Review the baseline dav1d threading configuration for this revision')
patched = original.replace(dependency, '    thread_dependency = declare_dependency()')
file.write_text(patched)
Path('/work/config/dav1d-single-thread.patch').write_text(''.join(difflib.unified_diff(
    original.splitlines(True), patched.splitlines(True), fromfile='a/meson.build', tofile='b/meson.build')))
PY
fi
(cat <<EOF
[binaries]
c = 'emcc'
cpp = 'em++'
ar = 'emar'
strip = 'emstrip'
[properties]
needs_exe_wrapper = true
[built-in options]
c_args = [$(printf "'%s', " $CFLAGS)]
c_link_args = [$(printf "'%s', " $LDFLAGS)]
[host_machine]
system = 'emscripten'
cpu_family = '$cpu'
cpu = '$cpu'
endian = 'little'
EOF
) > /work/config/emscripten.ini
meson setup /work/build/dav1d /work/dav1d --cross-file /work/config/emscripten.ini \
  --prefix "$lib/dav1d$suffix" --libdir lib --default-library static --buildtype release \
  -Denable_asm=false -Denable_tools=false -Denable_tests=false
ninja -C /work/build/dav1d -j4 install
cp /work/build/dav1d/meson-info/intro-buildoptions.json /work/config/dav1d-options.json
(
  cd /work/libvpx
  # The generic C target supports Emscripten's 32- and 64-bit pointer models.
  emconfigure ./configure --target=generic-gnu --prefix="$lib/libvpx$suffix" \
    --disable-examples --disable-unit-tests --disable-tools --disable-docs --disable-runtime-cpu-detect \
    --disable-multithread --enable-vp9-highbitdepth --enable-pic --extra-cflags="$CFLAGS" || { tail -100 config.log; exit 1; }
  emmake make -j4
  emmake make install
  cp vpx_config.h /work/config/
  cp config.log /work/config/libvpx-configure.log
)
(
  cd /work/speex
  ./autogen.sh
  emconfigure ./configure --host=wasm32-unknown-none --prefix="$lib/speex$suffix" --with-pic --disable-shared --enable-static
  emmake make -C libspeex -j4
  emmake make -C libspeex install
  emmake make -C include install
  cp config.h /work/config/speex-config.h
)
(
  cd /work/zlib
  emconfigure ./configure --static --prefix="$lib/zlib$suffix"
  emmake make -j4 libz.a
  emmake make install
)
mkdir /work/build/ffmpeg
(
  cd /work/build/ffmpeg
  features=(--disable-websimd128 --disable-wasmatomic --enable-pthreads)
  if [[ "$variant" == baseline ]]; then features=(--disable-websimd128 --enable-wasmatomic --disable-pthreads); fi
  if [[ "$variant" == simd || "$variant" == 64 ]]; then features=(--enable-websimd128 --disable-wasmatomic --enable-pthreads); fi
  emconfigure /work/FFmpeg/configure --prefix="$lib/ffmpeg$suffix" --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib \
    --target-os=none --arch=webassembly --cpu=generic --enable-cross-compile --enable-pic --enable-gpl --enable-version3 \
    --disable-autodetect --disable-programs --disable-doc --disable-everything --disable-avdevice --disable-avfilter \
    --disable-avformat --enable-avcodec --disable-postproc --enable-swscale --enable-swresample \
    --extra-cflags="-I/work/libmedia/packages/cheap/include $CFLAGS" --extra-ldflags="$LDFLAGS" "${features[@]}"
  emmake make -j4 install
  cp config.h /work/config/ffmpeg-utilities.h
)
unset CFLAGS CXXFLAGS LDFLAGS
# Save each configure result before the engine's per-decoder temporary directory is retired.
python3 - <<'PY'
import difflib
from pathlib import Path
p = Path("build/build-ffmpeg-decoder.sh")
s = p.read_text()
needle = 'mkdir -p "$DIRNAME"'
assert s.count(needle) == 1
traced = s.replace(needle, 'cp config.h "/work/config/ffmpeg-$decode.h"\n'
                   'cp config_components.h "/work/config/components-$decode.h"\n' + needle)
p.write_text(traced)
Path('/work/config/config-capture.patch').write_text(''.join(difflib.unified_diff(
    s.splitlines(True), traced.splitlines(True), fromfile='a/' + str(p), tofile='b/' + str(p))))
PY
for codec in $(node -p "require('/client/packages/libmedia-custom/engine.json').decoders.join(' ')"); do
  bash -ex build/build-ffmpeg-decoder.sh "$codec" "${args[@]}"
  bash -ex build/build-decoder.sh "$codec" "${args[@]}"
done
for utility in resample scale stretchpitch; do
  bash -ex "build/build-$utility.sh" "${args[@]}"
done
