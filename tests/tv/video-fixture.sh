#!/usr/bin/env bash
set -euo pipefail
mkdir -p "$1"
picture=$(mktemp)
trap 'rm -f -- "$picture"' EXIT
ffmpeg -loglevel error -y -f lavfi -i 'color=lime:s=256x144:r=12:d=24' \
  -f lavfi -i 'color=magenta:s=256x144:r=12:d=36' \
  -filter_complex '[0:v][1:v]concat=n=2:v=1:a=0[v]' -map '[v]' \
  -c:v libx264 -threads 1 -g 12 -pix_fmt yuv420p -f matroska "$picture"
python3 tests/native/track-fixture.py ffmpeg "$1/Television colors.mkv" "$picture"
cp tests/tv/comments.xml "$1/Television colors.xml"
shasum -a 256 "$1/Television colors.mkv"
