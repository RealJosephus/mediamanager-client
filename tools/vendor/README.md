# Following upstream sources

Run [Upstream source replay](../../.github/workflows/upstream-sources.yml) on GitHub Actions before changing an upstream pin. The `locked` target replays the checked-in pins and resolves the configured libmedia branch. The other targets preview a release without changing the branch. Candidate jobs read specific source files and apply any local patches in a temporary directory. They never execute upstream build scripts. Native playback and browser jobs cover builds and behavior after the update lands.

| Input | Source of truth | Upgrade procedure |
| --- | --- | --- |
| Wry | [Published crate and patch series](../../vendor/wry-patches/series.json) | Follow the [Wry instructions](../../vendor/wry/PROVENANCE.md). The preview takes a crate version and SHA-256. |
| mpv, FFmpeg, libplacebo, libass, rubberband, edge264mvc and ncnn | [Native sources](../../apps/tauri/native-sources.json), [codec sources](../../apps/tauri/codec-dependencies.json), [Android sources](../../apps/tauri/android/codec-dependencies.json) and [ncnn](../../apps/tauri/depth/ncnn.json) | Use target `native`, the component key and a full Git commit. Edit the listed manifest together with any tags, archive digests and [patches](../patches). |
| MPVKit | [MoltenVK patch URL and digest](../patch-mpv-moltenvk.sh) | Update the commit and digest together. The mpv replay applies the verified patch before local changes on Apple platforms. |
| libmedia | [Engine repository and branch](../../packages/libmedia-custom/engine.json) | Maintain player changes and their tests in the [fork](https://github.com/RealJosephus/libmedia). Preview a commit with target `native` and component `libmedia`. The preview checks that the player source is accessible. The browser workflow builds and tests the revision resolved for its own run. |
| pnpm packages | [Workspace patches](../../pnpm-workspace.yaml) and pnpm lockfile | Update the dependency and version-qualified patch together using `pnpm patch` and `pnpm patch-commit`. CI installs from the frozen lockfile. |
| Shader sources | [Source and output hashes](../../packages/plugins/shader-pack/sources.json) | Use target `shader`, the upstream key and a full Git commit. Follow the shader procedure below. |
| MediaPipe | [Model manifest](../../packages/plugins/mask-mediapipe-selfie/model.json) | Pin the release URL, storage generation, byte length, digest, tensor contract and license source. Run `python tools/vendor/plugins.py update --component mediapipe` and refresh NOTICE. |
| Depth models and OpenXR | [Model manifest](../../packages/plugins/zipdepth/model.json) and [loader manifest](../../apps/tauri/quest/sources.json) | Refresh release, asset and archive pins as a unit. The [model importer](../fetch-depth-model.mjs) and [Quest build](../build-quest-runtime.sh) already fetch verified files. |

## Web player builds

`pnpm web:engine` resolves the configured branch once, builds AVPlayer from that commit and records the revision in `.test-input/web-engine/current`. The Web build and local server can then read the prepared revision offline. Run preparation again to pick up a newer fork commit. The `--full` option also builds the WASM variants using the separate FFmpeg revision and toolchain digest.

To reproduce a specific player build, set `MM_LIBMEDIA_REVISION` to its full 40-character lowercase Git commit ID for preparation and packaging. Clear the override to resume tracking the branch. See the [revision resolver](../../packages/libmedia-custom/player-build.mjs) and [release instructions](../release/README.md).

## Patch compatibility

`python tools/vendor/native.py list` shows patched components and their lock files. For a candidate use `python tools/vendor/native.py preview --component mpv --revision COMMIT`. The replay reads patch order from the platform build scripts. A failed patch that applies in reverse is reported for review. Check why upstream changed before removing it. Keep the platform regression test even when the upstream implementation takes over.

## Shader updates

Use `python tools/vendor/plugins.py preview --component KEY --revision COMMIT`. The importer maps unmodified files and notices by their original hashes. The overlay and Deband ports have separate diffs under this directory. When the source of a manually translated WGSL implementation changes, preview prints the affected relative paths. Review those translations and supply them under a separate directory with the same layout.

Run `python tools/vendor/plugins.py update --component KEY --revision COMMIT`, adding `--ports DIRECTORY` when needed. The update refuses to overwrite unrecorded local changes or import ambiguous file mappings. Keep the source manifest, kernels, adaptations and notices in one commit. Confirm the GPU and native rendering tests as well as the source replay.
