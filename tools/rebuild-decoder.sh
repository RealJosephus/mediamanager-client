#!/usr/bin/env bash
set -euo pipefail

bundle=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$bundle"
node --input-type=module <<'JS' > "$work/checksums"
import manifest from './build-manifest.json' with { type: 'json' };
for (const file of [...manifest.sources, ...manifest.artifacts]) console.log(`${file.sha256}  ${file.file}`);
JS
sha256sum -c "$work/checksums"
tar -xzf source/libmedia.tar.gz -C "$work"
tar -xzf source/ffmpeg.tar.gz -C "$work"
pnpm --dir "$work/libmedia/packages/cheap" --ignore-workspace install --frozen-lockfile --ignore-scripts --prod
toolchain=$(node -p "require('./build-manifest.json').toolchain")
docker run --rm --user "$(id -u):$(id -g)" -v "$work:/work" -w /work/libmedia \
  -e EMSDK=/emsdk -e LIBMEDIA_DIST=/work/output -e BUILD_JOBS=4 \
  "$toolchain" bash -ec './build/build-ffmpeg-decoder.sh truehd 1 1 0 && ./build/build-decoder.sh truehd 1 1 0'
cmp decode/truehd-simd.wasm "$work/output/decode/truehd-simd.wasm"
