#!/usr/bin/env bash
set -euo pipefail
out=$1
mkdir -p "$out"
python3 tests/browser/book-fixtures.py "$out/books" --long-chapter
ffmpeg -v error -y -f lavfi -i 'sine=frequency=440:sample_rate=16000:duration=3' "$out/prelude.wav"
ffmpeg -v error -y -f lavfi -i 'sine=frequency=660:sample_rate=16000:duration=120' "$out/coda.wav"
(cd "$out" && ffmpeg -v error -y -f lavfi -i 'color=cyan:s=256x144:r=12' -f lavfi -i 'sine=frequency=330' \
  -t 60 -c:v libx264 -threads 1 -pix_fmt yuv420p -g 24 -sc_threshold 0 -c:a aac \
  -f hls -hls_time 2 -hls_list_size 0 -hls_playlist_type event -hls_flags omit_endlist -hls_segment_filename 'part%02d.ts' live.m3u8)
