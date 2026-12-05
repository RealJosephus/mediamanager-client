#!/usr/bin/env bash
set -euo pipefail

prefix=$(cd "$1" && pwd)
out=$(cd "$2" && pwd)/surface-apk
root=$(pwd)
sdk="$ANDROID_HOME/build-tools/35.0.0"
api="$ANDROID_HOME/platforms/android-35/android.jar"
mkdir -p "$out"/{assets,classes,lib/x86_64}
ffmpeg -v error -f lavfi -i 'color=lime:s=128x72:r=8:d=30' -f lavfi -i 'color=magenta:s=128x72:r=8:d=30' \
  -filter_complex 'concat=n=2:v=1:a=0' -threads 1 -c:v ffv1 -fflags +bitexact -y "$out/assets/colors.mkv"
sha256sum "$out/assets/colors.mkv" "$prefix/lib/libmpv.so" "$prefix/lib/libmediamanager_android.so"
cp -L "$prefix"/lib/*.so "$out/lib/x86_64/"
javac --release 8 -classpath "$api" -d "$out/classes" \
  apps/tauri/android/java/dev/mediamanager/playback/PlaybackSurface.java tests/native/android-app/SurfaceActivity.java
jar cf "$out/classes.jar" -C "$out/classes" .
"$sdk/d8" --min-api 23 --lib "$api" --output "$out" "$out/classes.jar"
"$sdk/aapt2" link -I "$api" --manifest tests/native/android-app/AndroidManifest.xml -A "$out/assets" -o "$out/unsigned.apk"
cd "$out"
zip -q -0 unsigned.apk classes.dex lib/x86_64/*.so
"$sdk/zipalign" -P 16 -f 4 unsigned.apk aligned.apk
keytool -genkeypair -noprompt -keystore test.p12 -storepass android -alias test -keypass android \
  -keyalg RSA -keysize 2048 -validity 2 -dname CN=PlaybackTest
"$sdk/apksigner" sign --ks test.p12 --ks-pass pass:android --out surface.apk aligned.apk
"$sdk/zipalign" -c -P 16 4 surface.apk
adb install --no-incremental -r surface.apk
adb logcat -b all -T 1 > "$out/device.log" 2>&1 &
logs=$!
trap 'kill "$logs" 2>/dev/null || true' EXIT
/usr/bin/python3 "$root/tests/native/android-surface.py" "$out"
