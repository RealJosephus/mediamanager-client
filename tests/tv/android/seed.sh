#!/usr/bin/env bash
set -euo pipefail
out=$1
sdk="$ANDROID_HOME/build-tools/36.0.0"
api="$ANDROID_HOME/platforms/android-36/android.jar"
mkdir -p "$out/classes" "$out/assets/videos"
python3 tests/tv/fixtures.py "$out/assets/photos"
bash tests/tv/video-fixture.sh "$out/assets/videos"
javac --release 8 -classpath "$api" -d "$out/classes" tests/tv/android/*.java
jar cf "$out/classes.jar" -C "$out/classes" .
"$sdk/d8" --min-api 24 --lib "$api" --output "$out" "$out/classes.jar"
"$sdk/aapt2" link -I "$api" --manifest tests/tv/android/AndroidManifest.xml -A "$out/assets" -o "$out/unsigned.apk"
(cd "$out" && zip -q -0 unsigned.apk classes.dex)
"$sdk/zipalign" -f 4 "$out/unsigned.apk" "$out/aligned.apk"
"$sdk/apksigner" sign --ks apps/tv/android/app/debug.keystore --ks-pass pass:android --out "$out/seed.apk" "$out/aligned.apk"
bash tests/tv/android/install.sh "$out/seed.apk" dev.mediamanager.tv.fixtures
adb shell am instrument -w dev.mediamanager.tv.fixtures/.SeedPhotos | tee "$out/seed.log"
grep -F 'Seeded 256 photos' "$out/seed.log"
