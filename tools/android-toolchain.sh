# Shared NDK target settings for Android FFmpeg, libmpv and the JNI host.
case "$abi" in
  arm64-v8a) arch=aarch64; cpu=armv8-a; triple=aarch64-linux-android; rust_target=$triple ;;
  armeabi-v7a) arch=arm; cpu=armv7-a; triple=armv7a-linux-androideabi; rust_target=armv7-linux-androideabi ;;
  x86_64) arch=x86_64; cpu=x86_64; triple=x86_64-linux-android; rust_target=$triple ;;
  *) echo "Unsupported Android ABI: $abi" >&2; exit 2 ;;
esac
ndk=${ANDROID_NDK_ROOT:?Set ANDROID_NDK_ROOT to the Android NDK directory}
toolchain="$ndk/toolchains/llvm/prebuilt/linux-x86_64"
export PATH="$toolchain/bin:$PATH"
compiler="$triple${ANDROID_API:-23}-clang"
prefix="$work/install/$abi"
page_flags='-Wl,-z,max-page-size=16384,-z,common-page-size=16384'
