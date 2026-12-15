# Client release bundles

Run **Client release artifacts** for the selected client revision in GitHub Actions. Each
`mediamanager-client-*` artifact contains one complete distribution. Download and unpack
one artifact per directory. The workflow builds from a clean checkout and uploads each
bundle only after inspecting its final product and verifying the sidecars.

Leave `targets` at `all` for a complete release. To diagnose a build on a new revision,
enter a comma-separated selection such as `android:x86_64,android-tv:arm64-v8a`.
A target without a variant builds all of its ABIs. The `web` target includes the
toolchain and all four WASM variants. Each selected build runs the full packaging checks.

| Target | Product |
| --- | --- |
| Web/PWA | Static Vite distribution, service worker, AVPlayer from the libmedia fork and four variants of every shipped decoder and playback utility |
| Windows x86-64 | MSVC Tauri executable, resources and its MinGW/UCRT playback DLL closure |
| Linux x86-64 | Portable directory with launcher, resources and the built shared libraries. The host supplies the GTK, WebKit and other system libraries listed in the dynamic-link report |
| macOS arm64 | Tauri application bundle with relocated frameworks, MoltenVK and ad hoc signature |
| iOS arm64 | Unsigned iPhone device application from the Tauri release archive |
| Android / Quest | Per-ABI Tauri release APK. The arm64 APK serves both phone and Quest and includes the ncnn depth runtime |
| Android TV | Release APK per ABI with the native playback surface, local Web reader and Hermes program images |
| Apple TV arm64 | Unsigned tvOS device application with Hermes, the native reader and the statically linked playback libraries |

`build-manifest.json` identifies the Git commit, runner, tool versions, product and
SHA-256 inventory. `members` measures files inside the actual APK or distribution
tarball. `frontend` records the packaged UI, including offsets and encoded hashes inside
Tauri executables. `plugins` describes raw assets, bundler inputs, native shader bytes,
compiled mask graphs and embedded Hermes images. The ZipDepth descriptor records the
download hashes and tensor layouts. `bundledModelFiles` lists any matching weights in
the product.

The APK jobs check release build type, certificate status, ZIP alignment and the
load segments of every packaged shared object. They reject the Android development
certificate. The standard workflow produces unsigned APKs for distributor signing.

`LICENSE` contains the complete project license. `THIRD-PARTY-NOTICES.txt` includes the
attributions and license bodies. `licenses/` stores the original texts by SHA-256 and
`locks/licenses.json` maps each text to its origins. The dependency caches and notices
also cover build-time packages. Use the frontend, plugin, native link and final-member
inventories to identify what shipped.

`source/` contains the client, upstream Git snapshots with their commit objects and
gitlinks, shader originals, and the registry inputs needed on the recorded platform.
`locks/` includes the pnpm and Cargo locks, applied package patches, installed package
indices and target-specific dependency locks. Android bundles include the resolved Gradle
runtime graph, Maven sources and Gradle wrapper distribution. Apple TV includes the
integrated Xcode project and Pods. Desktop package receipts identify the external
libraries shipped with the app.

The release gate restores the archived client and pnpm store, then installs with the
frozen lockfile in offline mode. It also resolves each applicable Cargo.lock from
the extracted vendor archive with an empty Cargo home. `offlineVerification` links
to the installation log and Cargo metadata, including the bitmap subtitle and PDF
color management workspaces on targets that ship those WASM modules.

`evidence/` includes native build commands, applied source diffs, source additions,
FFmpeg configuration, Meson options, CMake caches, Cargo fingerprints and device linker
maps where applicable. Android records each packaged ELF's ABI, load alignments,
executable segment hash, ZIP compression and offset, plus the SDK zipalign and signature
reports. The Web codec jobs compile from pinned inputs and retain their actual
configuration and module inspections. For upstream-distributed binaries, the bundle
retains the exact package input, available source and build recipes, and metadata read
from the binary. An upstream recipe alone does not establish a compiler invocation.
The Web release records the resolved libmedia commit in `sources.libmedia.commit`
in `build-manifest.json`. The [rebuild script](rebuild.sh) reuses that commit even
if the [configured branch](../../packages/libmedia-custom/engine.json) has advanced.
The libmedia snapshot includes the upstream locks and differences for its vendored
common, cheap and SoundTouch sources. The standalone player build records its
effective npm lock and omits the separate template compiler from the distribution.

## Verify and rebuild

From the downloaded artifact directory, use Python 3.12 or later and Git.

```sh
python -B restore.py --verify
python -B restore.py --to /absolute/path/to/new-workspace
cd /absolute/path/to/new-workspace/client
bash tools/release/rebuild.sh
```

Verification recomputes every sidecar hash and every packaged member hash. Restoration
checks the Git objects, creates a checkout of the recorded revision, and expands the
dependency stores. The rebuild uses the ordinary client build scripts with the restored
sources and offline registry configuration. It writes the resulting product path to
`rebuild/client-release/product-path` under the new workspace.

Provision the platform toolchain from the matching workflow job first. Install the
recorded Node and pnpm executables before going offline. A different pnpm major can
try to download the project version even with a populated package store. Native builds need the matching Rust toolchain, targets,
cargo-c, native compiler, Meson, Ninja, CMake and platform development dependencies.
Windows uses the UCRT64 MSYS2 environment, Visual Studio and `UCRT_RUNTIME` set to the
absolute UCRT64 bin directory. If a DLL package omits the license text and has no
matching SPDX text, the packager reads the signed MSYS2 source archive. For Git
sources it reads the tree pinned by the package's `.SRCINFO` from the archived
objects, independent of the current upstream branch.
Android needs the recorded JDK, SDK, build-tools and
`ANDROID_NDK_ROOT`. Apple builds need the matching Xcode SDK and Homebrew tools. The
Web bundle includes the Docker image used by all four codec builds. Device signing,
notarization and store submission use the distributor's credentials in a separate step.

Compare a rebuild against the original member hashes and configuration. SDK versions,
signatures, linker UUIDs and absolute build paths can affect byte identity. Only hashes
measured in a particular run describe that run's outputs.

## Quest 3 playback evidence

Keep the original `build-manifest.json` from Actions and the exact APK installed after
distributor signing. From the client checkout, use Python 3.11 or newer to match
the uncompressed files to the release and record the headset session.

```sh
python tests/native/quest-depth-soak.py --check-build --apk signed.apk --release-manifest build-manifest.json
python tests/native/quest-depth-soak.py session.jsonl --apk signed.apk --release-manifest build-manifest.json
python tests/native/quest-depth-soak.py --verify session.jsonl --apk signed.apk --release-manifest build-manifest.json
```

Start the second command with an authorized headset connected through ADB.
Enter immersive playback with ZipDepth enabled, wear the headset and play a 16:9
SDR movie with cuts and sound at normal speed for at least 30 uninterrupted minutes.
The collector records the installed package hash and checks each release member by
size and SHA-256. It allows extra APK v1 signature files. The last command checks
the recording offline. Use the distributor's signing tools separately to verify
the signing identity. Keep the original device records for hardware review.
