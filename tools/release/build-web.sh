#!/usr/bin/env bash
set -euo pipefail
root=$(pwd)
workspace=${MM_RELEASE_ROOT:?}
variants="$workspace/variants"
mkdir -p "$variants" "$workspace/player/avplayer" "$workspace/codecs"
for variant in baseline atomic simd 64; do
  # Actions preserves config/ and output/ below the common upload root.
  src="$RUNNER_TEMP/wasm/client-wasm-$variant"
  test -s "$src/config/modules.json"
  ln -s "$src" "$variants/$variant"
  for directory in decode resample scale stretchpitch; do
    mkdir -p "$workspace/codecs/$directory"
    cp "$src/output/$directory/"*.wasm "$workspace/codecs/$directory/"
  done
done
export MM_LIBMEDIA_REVISION
MM_LIBMEDIA_REVISION=$(jq -er .engineRevision "$variants/baseline/config/modules.json")
player_work=$(mktemp -d "$workspace/avplayer-XXXXXX")
node tools/prepare-web-engine.mjs --fresh-player "$player_work"
engine="$player_work/libmedia"
cp "$engine/dist/avplayer/"*.js "$workspace/player/avplayer/"
export LIBMEDIA_DIST="$workspace/player" WASM_DIST="$workspace/codecs"
export MM_RELEASE_CODEC_HASH
MM_RELEASE_CODEC_HASH=$(cd "$workspace" && find codecs player -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
pnpm --filter @mediamanager/web build
mkdir -p apps/web/dist/engine
node tools/release/assemble-web.mjs "$engine" "$variants" apps/web/dist
if [[ -n ${MM_REBUILD_FROM:-} ]]; then
  printf '%s\n' "$root/apps/web/dist" > "$workspace/product-path"
  exit 0
fi
engine_path=$(node --input-type=module -e "import { enginePath } from './apps/web/engine-assets.mjs'; console.log(enginePath)")
LIBMEDIA_DIST="$root/apps/web/dist/$engine_path" WASM_DIST="$root/apps/web/dist/$engine_path" HYBRID_AUDIO_CODEC=truehd \
  node --test --test-reporter=tap tests/browser/hybrid-playback.test.mjs | tee "$MM_RELEASE_EVIDENCE/hybrid-playback.tap"
python -B tools/release/package.py web pwa \
  --product apps/web/dist --web apps/web/dist --work "$engine" --variants "$variants" \
  --store "$npm_config_store_dir" --engine-npm-cache "$npm_config_cache" \
  --image "$RUNNER_TEMP/wasm/client-wasm-toolchain/toolchain.tar.gz" \
  --evidence "$MM_RELEASE_EVIDENCE" --cache "$workspace/source-cache" --out "$workspace/release"
