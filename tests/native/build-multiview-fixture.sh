#!/usr/bin/env bash
set -euo pipefail
work=$1
mkdir -p "$work"
archive="$work/x265_4.1.tar.gz"
curl --fail --silent --show-error --location --retry 3 https://download.videolan.org/pub/videolan/x265/x265_4.1.tar.gz -o "$archive"
echo "a31699c6a89806b74b0151e5e6a7df65de4b49050482fe5ebf8a4379d7af8f29  $archive" | sha256sum -c
tar -xzf "$archive" -C "$work"
# CMake 4 removed both legacy policies requested by the 4.1 release.
sed -i -e 's/SET CMP0025 OLD/SET CMP0025 NEW/' -e 's/SET CMP0054 OLD/SET CMP0054 NEW/' "$work/x265_4.1/source/CMakeLists.txt"
cmake -S "$work/x265_4.1/source" -B "$work/build" -G Ninja -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_POLICY_VERSION_MINIMUM=3.5 -DENABLE_MULTIVIEW=ON -DENABLE_ASSEMBLY=OFF -DENABLE_SHARED=OFF
cmake --build "$work/build" -j 4
python3 tests/native/multiview-fixture.py "$work/build/x265" "$2" "$work/movie"
