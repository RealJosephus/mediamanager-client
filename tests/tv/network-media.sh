#!/usr/bin/env bash
set -euo pipefail
out=$1
mkdir -p "$out"
python3 tests/browser/book-fixtures.py "$out/books" --long-chapter
ffmpeg -v error -y -i "$2" -map 0:a:1 -map_metadata -1 -map_chapters -1 -c:a flac "$out/companion.flac"
# Retain the source timeline and the selected commentary audio. Mark only the
# second scene so a paused seek can distinguish this rendition from DirectPlay.
ffmpeg -v error -y -i "$2" -map 0:v:0 -map 0:a:1 -map_chapters -1 \
  -vf "scale=640:360,drawbox=w=iw:h=ih:color=yellow:t=fill:enable='gte(t,24)'" \
  -c:v libx264 -threads 1 -pix_fmt yuv420p -g 24 -sc_threshold 0 -b:v 560k -maxrate 620k -bufsize 1240k \
  -c:a aac -b:a 80k -f hls -hls_time 2 -hls_list_size 0 -hls_playlist_type vod \
  -hls_segment_filename "$out/scene%02d.ts" "$out/main.m3u8"
ffmpeg -v error -y -i "$2" -map 0:v:0 -map 0:a:1 -map_chapters -1 \
  -vf "scale=320:180,drawbox=w=iw:h=ih:color=cyan:t=fill:enable='gte(t,24)'" \
  -c:v libx264 -threads 1 -pix_fmt yuv420p -g 24 -sc_threshold 0 -b:v 180k -maxrate 220k -bufsize 440k \
  -c:a aac -b:a 80k -f hls -hls_time 2 -hls_list_size 0 -hls_playlist_type vod \
  -hls_segment_filename "$out/small%02d.ts" "$out/low.m3u8"
cat > "$out/movie.m3u8" <<'PLAYLIST'
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=720000,RESOLUTION=640x360
main.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=320000,RESOLUTION=320x180
low.m3u8
PLAYLIST
ffmpeg -v error -y -f lavfi -i 'sine=frequency=440:sample_rate=16000:duration=3' "$out/prelude.wav"
ffmpeg -v error -y -f lavfi -i 'sine=frequency=660:sample_rate=16000:duration=120' "$out/coda.wav"
ffmpeg -v error -y -f lavfi -i 'sine=frequency=880:sample_rate=16000:duration=120' "$out/spoken.wav"
(cd "$out" && ffmpeg -v error -y -f lavfi -i 'color=cyan:s=256x144:r=12' -f lavfi -i 'sine=frequency=330' \
  -t 60 -c:v libx264 -threads 1 -pix_fmt yuv420p -g 24 -sc_threshold 0 -c:a aac \
  -f hls -hls_time 2 -hls_list_size 0 -hls_playlist_type event -hls_flags omit_endlist -hls_segment_filename 'part%02d.ts' live.m3u8)
ffprobe -v error -show_entries stream=index,codec_type,codec_name,width,height,channels -of json "$out/part00.ts" > "$out/studio-live.json"
