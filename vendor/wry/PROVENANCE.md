# Wry source and updates

The [patch series](../wry-patches/series.json) pins a [published Wry crate](https://crates.io/crates/wry), its SHA-256 digest and the source files owned by each patch. Both Tauri and the desktop child views resolve to this directory. The Linux client validation job reconstructs the tree from the archive and checks every file and Cargo resolution. A normal build uses the checked-in source offline.

We retain the upstream library, build script, normalized Cargo manifest, README and license files. Only example targets are removed from the manifest. The local patches have distinct purposes.

- `01-application-frame` confines Tauri initialization and IPC to the application document. WebView2 checks the main frame. Android checks the initial application origin and main frame, with a revocable message port for older WebViews.
- `02-private-context` shares an in-memory WebKitGTK context across private tabs in one profile.
- `03-transfer-owner` routes WebKitGTK context-wide download signals to the initiating view. WebKitGTK and WKDownload bind cancellation and completion to each accepted transfer. The shared builder and WebView2 implementation live in `01-application-frame`, which owns those files. Each path belongs to one patch.

## Updating

To check the newest stable release in one step, dispatch [Upstream source replay](../../.github/workflows/upstream-sources.yml) with target `wry-latest` or run `python tools/vendor/wry.py preview --latest`. The output includes the candidate version and digest even if the patches conflict. Upgrades always require both explicitly.

The desktop crate requests the pinned version through crates.io. The workspace patch resolves it to the same source as Tauri and keeps upstream code outside workspace formatting. The upgrade command updates the desktop requirement alongside the patch series.

Run the following from the client root with Python 3.11 or newer and Git. The tool uses Cargo's local crates.io cache when possible. Pass `--crate FILE` for a local archive with the same digest.

```sh
python tools/vendor/wry.py latest
python tools/vendor/wry.py preview --version VERSION --sha256 SHA256
python tools/vendor/wry.py upgrade --version VERSION --sha256 SHA256
cargo update --manifest-path apps/tauri/Cargo.toml -p wry --precise VERSION
python tools/vendor/wry.py check
```

Review the upstream changes and the resulting diff. Preview never changes the checkout. It reports patches that apply in reverse as candidates for removal. A conflict stops the upgrade before any replacement. For a conflict, preview again with `--export NEW_DIRECTORY`. This produces the candidate with all clean patches applied. Review each remaining change against upstream, edit that candidate, then run the upgrade command with `--resolved NEW_DIRECTORY`. The tool drops fully integrated changes, regenerates the remaining patches, and rejects unassigned source edits.

If upstream reorganizes files, copy the `patches` object from `series.json` into a separate JSON file, update its paths and pass `--assignments FILE` with `--resolved`. Leave the old series intact for verification. The tool verifies both the old checkout and a fresh reconstruction of the new series before replacing files. If Tauri's version range excludes the new Wry release, update Tauri in the same change.

For a local fix, edit the source, assign changed paths to a patch in the series and run `python tools/vendor/wry.py record`. Commit the patch and source together. Review the CI results for the frame restrictions, isolated child views, transfers and the supported native platforms. A clean patch application alone cannot establish that a security restriction still works.
