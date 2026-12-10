#!/usr/bin/env bash
# Two poses with a known silhouette. H.264 exercises hardware frame import where the runner has a decoder.
set -euo pipefail
"$1" -y -loglevel error -loop 1 -framerate 12 -i tests/browser/fixtures/mask-portrait.png \
  -vf "hflip=enable='gte(t,2)',format=yuv420p" -t 5 -threads 1 -c:v libx264 -preset fast -crf 15 \
  -profile:v baseline -g 12 -bf 0 "$2"
