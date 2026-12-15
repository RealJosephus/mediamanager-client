#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
variant=$1
work=$2
mkdir -p "$work/config"
work=$(cd "$work" && pwd)
cd "$root"
jq '.["web-engine"] | del(.soundtouch)' tools/release/components.json > "$work/sources.json"
export MM_LIBMEDIA_REVISION
MM_LIBMEDIA_REVISION=$(node packages/libmedia-custom/player-build.mjs)
jq -s '.[0] + {libmedia:{repository:.[1].repository,commit:env.MM_LIBMEDIA_REVISION},FFmpeg:{repository:.[1].ffmpeg.repository,commit:.[1].ffmpeg.revision}}' \
  "$work/sources.json" packages/libmedia-custom/engine.json > "$work/checkouts.json"
bash tools/fetch-codec-sources.sh "$work" "$work/checkouts.json" "$work/licenses"
python - "$work" <<'PY'
import json, subprocess, sys
from pathlib import Path
root = Path(sys.argv[1])
pins = json.loads((root / "checkouts.json").read_bytes())
for name, pin in pins.items():
    url = subprocess.check_output(["git", "-C", root / name, "remote", "get-url", "origin"], text=True).strip()
    # Offline rebuilds rewrite transport URLs to the verified local mirrors.
    commit = subprocess.check_output(["git", "-C", root / name, "rev-parse", "HEAD"], text=True).strip()
    if commit != pin["commit"]:
        raise ValueError(f"{name} source revision mismatch")
    pin["transport"] = url
(root / "config/codec-sources.json").write_text(json.dumps(pins, sort_keys=True, indent=2) + "\n")
PY
# This private build tree is created above. Exclude every precompiled codec (including upstream dist).
mv "$work/libmedia" "$work/engine-checkout"
mkdir "$work/libmedia"
git -C "$work/engine-checkout" archive HEAD -- build packages | tar -xf - -C "$work/libmedia"
pnpm --dir "$work/libmedia/packages/cheap" --ignore-workspace install --prod --frozen-lockfile --ignore-scripts --store-dir "$npm_config_store_dir"
image=${MM_WASM_IMAGE:?Load the archived release toolchain image}
docker run --network=none --rm -v "$work:/work" -v "$root:/client:ro" "$image" bash -ec '
  mkdir -p /work/config
  dpkg-query -W > /work/config/toolchain-packages.txt
  bash -ex /client/tools/release/web-codecs.sh "$1" > /work/config/build.log 2>&1 || { tail -100 /work/config/build.log; exit 1; }
  chmod -R a+rX /work/output /work/config
' -- "$variant"
docker image inspect --format '{{.Id}}' "$image" > "$work/config/image-id"
node tools/inspect-decoders.ts "$work/engine-checkout" "$work/output" "$variant" --playback-only > "$work/config/modules.json"
