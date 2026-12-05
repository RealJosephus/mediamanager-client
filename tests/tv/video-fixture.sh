#!/usr/bin/env bash
set -euo pipefail
mkdir -p "$1"
ffmpeg -loglevel error -y -f lavfi -i 'color=lime:s=256x144:r=12:d=24' \
  -f lavfi -i 'color=magenta:s=256x144:r=12:d=36' -f lavfi -i 'sine=frequency=440:sample_rate=48000' \
  -filter_complex '[0:v][1:v]concat=n=2:v=1:a=0[v]' -map '[v]' -map 2:a -t 60 \
  -c:v libx264 -threads 1 -g 12 -pix_fmt yuv420p -c:a flac -fflags +bitexact -map_metadata -1 "$1/Television colors.mkv"
shasum -a 256 "$1/Television colors.mkv"
