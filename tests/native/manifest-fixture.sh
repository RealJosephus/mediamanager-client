#!/usr/bin/env bash
set -euo pipefail
mkdir -p "$2"
cd "$2"
inputs=(-v error -y -f lavfi -i color=yellow:s=640x360:r=12:d=16
  -f lavfi -i color=cyan:s=320x180:r=12:d=16 -f lavfi -i sine=frequency=880:sample_rate=48000:duration=16)
video=(-c:v libx264 -threads 1 -pix_fmt yuv420p -bf 0 -g 24 -sc_threshold 0 -b:v:0 600k -b:v:1 180k -c:a aac -b:a 80k)
"$1" "${inputs[@]}" -map 0:v -map 2:a -map 1:v -map 2:a "${video[@]}" -f hls \
  -var_stream_map 'v:0,a:0 v:1,a:1' -master_pl_name master.m3u8 -hls_time 2 -hls_playlist_type vod \
  -hls_segment_filename 'variant%v-%02d.ts' 'variant%v.m3u8'
"$1" "${inputs[@]}" -map 0:v -map 1:v -map 2:a "${video[@]}" -f dash -seg_duration 2 \
  -adaptation_sets 'id=0,streams=v id=1,streams=a' master.mpd
split=(-c:v libx264 -threads 1 -pix_fmt yuv420p -bf 0 -g 24 -movflags +faststart)
"$1" "${inputs[@]}" -map 0:v "${split[@]}" split-high.mp4 \
  -map 1:v "${split[@]}" split-low.mp4 -map 2:a -c:a aac -movflags +faststart split-audio.mp4
"$1" -v error -y -f lavfi -i sine=frequency=440:sample_rate=44100:duration=2 -c:a flac first.flac
"$1" -v error -y -f lavfi -i sine=frequency=880:sample_rate=48000:duration=5 -c:a flac second.flac
sha256sum first.flac second.flac master.m3u8 master.mpd variant*.m3u8 split-*.mp4
