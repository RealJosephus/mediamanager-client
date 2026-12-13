"""Create release sidecars from the final client payload and the build that produced it."""
import argparse
import json
import os
import re
import shlex
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path

from desktop import msys_source_licenses
from native import ANDROID, native
from payload import Payload, measured
from registries import SPDX, cargo, gradle, license_expression, npm, npm_packages, pods, spdx_texts, verify_pnpm
from sources import ROOT, LICENSE, Sources, archive_tree, digest, git, record, write_json

TARGETS = ("web", "linux", "windows", "macos", "ios", "android", "android-quest", "android-tv", "apple-tv")
PINS = json.loads((ROOT / "tools/release/components.json").read_bytes())


def repository(pin):
    return pin if pin.startswith("https://") else "https://github.com/" + pin


def wasm_commands(log):
    commands = {}
    with log.open(encoding="utf-8", errors="replace") as stream:
        for line in stream:
            if not line.startswith("+") or " -o /work/output/" not in line:
                continue
            args = shlex.split(line.lstrip("+ "))
            if Path(args[0]).name not in ("emcc", "em++", "node", "wasm-opt"):
                continue
            file = args[args.index("-o") + 1].removeprefix("/work/output/")
            if file.endswith(".wasm"):
                commands.setdefault(file, []).append(args)
    return commands


def web_inputs(sources, target, web, installed, payload, texts=None):
    if target == "apple-tv":
        groups = ["tv", "reader-apple"]
    elif target == "android-tv":
        groups = ["tv", "reader-web", "android-tv"]
    else:
        groups = ["web-ui", "reader-web"]
    if target == "web":
        groups.append("web-engine")
    groups.append("zip")
    binary_sources = {}
    for group in groups:
        for name, pin in PINS[group].items():
            url, commit = repository(pin["repository"]), pin["commit"]
            repo = sources.checkout(url, commit)
            part = sources.add_git(name, url, commit, repo=repo, recurse=pin.get("submodules", False), recipes=pin.get("recipes", ()))
            for path in pin.get("licenseHeaders", []):
                header, end, _ = git(repo, "show", commit + ":" + path).partition(b"*/")
                if not end or not header.startswith(b"/*"):
                    raise ValueError(f"Missing upstream license header: {name}/{path}")
                part["licenses"].append(sources.license(name + "/" + path, header + end + b"\n"))
            if "licenseManifest" in pin:
                declaration = json.loads(git(repo, "show", commit + ":" + pin["licenseManifest"]))["license"]
                part["licenses"].extend(license_expression(sources, texts or spdx_texts(sources), name, declaration))
            if "package" in pin:
                if pin["package"] not in installed:
                    raise ValueError(f"Source pin does not match installed npm package: {pin['package']}")
                part["npm"] = pin["package"]
            for original, pattern in pin.get("binaries", {}).items():
                sha = measured(git(repo, "show", commit + ":" + original))["sha256"]
                matches = [f for f in web.glob(pattern) if digest(f) == sha]
                if len(matches) != 1:
                    raise ValueError(f"Expected bytes from {name}:{original} in {pattern}")
                file = matches[0].relative_to(web).as_posix()
                binary_sources[file] = {"component": name, "upstreamArtifact": original, "sha256": sha,
                                        "dependencies": pin.get("dependencies", {}).get(original, [])}
            if name == "jassub":
                files = git(repo, "ls-tree", "-r", "--name-only", commit, "--", "build/patches").decode().splitlines()
                part["patches"] = [sources.evidence(name, f, git(repo, "show", commit + ":" + f)) for f in files if f.endswith(".patch")]
    if web:
        # Some npm releases have generated WASM that is not checked into the source project.
        # Locate those exact installed binaries by digest, including both bitmap-subtitle variants.
        packages = {"libbitsub": ROOT / "packages/libmedia-custom/node_modules/libbitsub",
                    "mediapipe": ROOT / "apps/web/node_modules/@mediapipe/tasks-vision"}
        for file in sorted(web.rglob("*.wasm")):
            key = file.relative_to(web).as_posix()
            if key.startswith("engine/") or key in binary_sources:
                continue
            sha = digest(file)
            found = [(name, src.relative_to(directory).as_posix()) for name, directory in packages.items()
                     for src in directory.rglob("*.wasm") if src.stat().st_size == file.stat().st_size and digest(src) == sha]
            if len(found) != 1 or found[0][0] not in sources.components:
                raise ValueError(f"No corresponding source for shipped WebAssembly module: {key}")
            name, original = found[0]
            binary_sources[key] = {"component": name, "npmFile": original, "sha256": sha,
                                   "dependencies": PINS["web-ui"][name].get("dependencies", {}).get(original, [])}
        if target == "android-tv":
            for key, src in binary_sources.items():
                if payload.files["assets/reader/" + key]["sha256"] != src["sha256"]:
                    raise ValueError(f"Android TV reader differs from the generated Vite output: {key}")
        for file, binary in binary_sources.items():
            missing = set(binary["dependencies"]) - sources.components.keys()
            if missing:
                raise ValueError(f"Missing archived dependencies of {file}: {sorted(missing)}")
    return binary_sources


def engine(sources, checkout, web, variants):
    pin = json.loads((ROOT / "packages/libmedia-custom/engine.json").read_bytes())
    part = sources.add_git("libmedia", repository(pin["repository"]), pin["revision"], repo=checkout,
                           recurse=False)
    if git(checkout, "rev-parse", "HEAD").decode().strip() != pin["revision"]:
        raise ValueError("AVPlayer source differs from the engine lock")
    part["vendoredSources"] = json.loads(git(checkout, "show", "HEAD:build/vendor-origins.json"))
    for path, origin in part["vendoredSources"].items():
        name = "libmedia/" + path
        url, commit = origin["repository"], origin["commit"]
        bare = sources.checkout(url, commit)
        upstream = sources.add_git(name, url, commit, repo=bare, recurse=False)
        tree = git(bare, "rev-parse", commit + "^{tree}").decode().strip()
        if tree != origin["tree"]:
            raise ValueError(f"{path} origin tree differs from the engine's vendor lock")
        shipped = git(checkout, "rev-parse", "HEAD:" + path).decode().strip()
        alternates = git(bare, "rev-parse", "--path-format=absolute", "--git-path", "objects").decode().strip()
        changes = subprocess.check_output(["git", "-C", checkout, "diff", "--binary", "--no-renames", tree, shipped],
                                          env={**os.environ, "GIT_ALTERNATE_OBJECT_DIRECTORIES": alternates})
        origin.update(component=name, vendoredTree=shipped)
        upstream["patches"] = [sources.evidence(name, "vendored.patch", changes)] if changes else []
    patch = ROOT / "packages/libmedia-custom/player.patch"
    git(checkout, "apply", "--reverse", "--check", str(patch))
    part["playerPatch"] = record(patch, ROOT)
    diff = git(checkout, "diff", "--binary", "HEAD", "--", ".", ":(exclude)dist")
    part["patches"] = [sources.evidence("libmedia", "player-source.patch", diff)]
    # SoundTouch is compiled from libmedia's vendored C++ tree. Capture its differences
    # from upstream, including generated headers absent from the source release.
    soundtouch = sources.components["soundtouch"]
    repo = sources.checkout(soundtouch["repository"], soundtouch["commit"])
    subtree = "packages/audiostretchpitch/src/clib/soundtouch/"
    paths = git(checkout, "ls-tree", "-r", "--name-only", "HEAD", "--", subtree).decode().splitlines()
    upstream = set(git(repo, "ls-tree", "-r", "--name-only", soundtouch["commit"]).decode().splitlines())
    with tempfile.TemporaryDirectory(dir=sources.cache) as temp:
        directory = Path(temp)
        for path in paths:
            relative = path.removeprefix(subtree)
            original = relative if relative.startswith("include/") else "source/SoundTouch/" + relative
            for name, tree, rev, file in [("vendored", checkout, "HEAD", path), ("upstream", repo, soundtouch["commit"], original)]:
                if name == "upstream" and file not in upstream:
                    continue
                dest = directory / name / relative
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(git(tree, "show", rev + ":" + file))
        diff = subprocess.run(["git", "-c", "core.autocrlf=false", "diff", "--no-index", "--binary", "upstream", "vendored"],
                              cwd=directory, stdout=subprocess.PIPE)
        if diff.returncode not in (0, 1):
            raise ValueError("Cannot compare the vendored SoundTouch sources")
        soundtouch["patches"] = [sources.evidence("soundtouch", "libmedia-vendor.patch", diff.stdout)] if diff.stdout else []
        soundtouch["compiledTree"] = {"component": "libmedia", "path": subtree, "tree": git(checkout, "rev-parse", "HEAD:" + subtree.rstrip("/")).decode().strip()}
    sources.add_git("ffmpeg-wasm", repository(pin["ffmpeg"]["repository"]), pin["ffmpeg"]["revision"], recurse=False)
    folder = web / "engine" / (pin["revision"] + "-" + digest(patch)[:12] + "-" + os.environ["MM_RELEASE_CODEC_HASH"])
    if not (folder / "avplayer/avplayer.js").is_file():
        raise ValueError("Missing versioned AVPlayer")
    modules = {}
    builds = {}
    for variant in ("baseline", "atomic", "simd", "64"):
        config = variants / variant / "config"
        checkouts = json.loads((config / "codec-sources.json").read_bytes())
        expected_sources = {"libmedia", "FFmpeg", "dav1d", "libvpx", "speex", "zlib"}
        if checkouts.keys() != expected_sources:
            raise ValueError(f"Incorrect source inventory for {variant}")
        for name, checkout_pin in checkouts.items():
            src = sources.components["ffmpeg-wasm" if name == "FFmpeg" else name]
            if checkout_pin["commit"] != src["commit"] or repository(checkout_pin["repository"]) != src["repository"]:
                raise ValueError(f"Incorrect source for {variant}/{name}")
        report = json.loads((config / "modules.json").read_bytes())
        commands = wasm_commands(config / "build.log")
        if report["engineRevision"] != pin["revision"] or report["ffmpeg"] != pin["ffmpeg"] or report["toolchain"] != pin["toolchain"]:
            raise ValueError(f"Stale {variant} codec manifest")
        if report["clientRevision"] != git(ROOT, "rev-parse", "HEAD").decode().strip() or report["variant"] != variant:
            raise ValueError(f"Incorrect client revision or variant for {variant}")
        expected = set(pin["decoders"])
        for entry in report["artifacts"]:
            key = entry["file"]
            file = folder / key
            if entry["sha256"] != digest(file) or key in modules:
                raise ValueError(f"Unverified or duplicate WASM module: {key}")
            family = file.stem.split("-")[0]
            derives = ["libmedia"]
            if family == "stretchpitch":
                derives += ["soundtouch"]
            else:
                derives.append("ffmpeg-wasm")
            header = None
            if key.startswith("decode/"):
                expected.remove(family)
                if family in ("vp8", "vp9"):
                    derives.append("libvpx")
                elif family in ("png", "tiff"):
                    derives.append("zlib")
                elif family in ("av1", "speex"):
                    derives.append("dav1d" if family == "av1" else "speex")
                header = config / f"ffmpeg-{family}.h"
            elif family in ("resample", "scale"):
                header = config / "ffmpeg-utilities.h"
            steps = commands[key]
            if Path(steps[0][0]).name not in ("emcc", "em++") or not any("--bss" in step for step in steps):
                raise ValueError(f"Missing Emscripten link or post-link invocation for {key}")
            modules[key] = {**entry, "variant": variant, "components": derives, "commands": steps}
            if header:
                flags = re.search(rb'^#define FFMPEG_CONFIGURATION "(.*)"', header.read_bytes(), re.M)
                if not flags:
                    raise ValueError(f"Missing effective FFmpeg flags for {key}")
                modules[key]["ffmpegConfiguration"] = flags[1].decode()
        if expected or not (config / "build.log").stat().st_size:
            raise ValueError(f"Incomplete {variant} codec build")
        build = sources.output / "evidence" / ("wasm-" + variant + ".tar.gz")
        archive_tree(config, build)
        builds[variant] = record(build, sources.output)
    if set(modules) != {p.relative_to(folder).as_posix() for p in folder.rglob("*.wasm")}:
        raise ValueError("Web payload differs from the measured runtime codec set")
    return {"toolchain": pin["toolchain"], "path": folder.relative_to(web).as_posix(), "modules": modules, "buildEvidence": builds}


def shader_sources(sources, plugins):
    for plugin, item in plugins.items():
        for key, pin in item.get("sources", {}).items():
            url, commit = pin["repository"], pin["revision"]
            repo = sources.checkout(url, commit)
            files = pin["sources"]
            dest = sources.output / "source" / (plugin + "-" + key + ".tar.gz")
            # Some unrelated upstream paths cannot be checked out on Windows. Read exactly
            # the pinned Git blobs, without export-ignore, LFS filters or newline conversion.
            with tempfile.TemporaryDirectory(dir=sources.cache) as temp:
                root = Path(temp)
                for name, sha in files.items():
                    data = git(repo, "show", commit + ":" + name)
                    if measured(data)["sha256"] != sha:
                        raise ValueError(f"Upstream shader source mismatch: {url}@{commit}/{name}")
                    path = root / name
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(data)
                archive_tree(root, dest)
            sources.components[plugin + "/" + key] = {"repository": url, "commit": commit, "archive": record(dest, sources.output),
                                                      "files": files, "license": pin["license"], "adaptation": pin.get("adaptation"),
                                                      "licenses": [sources.license(plugin + "/" + pin["notice"],
                                                                  (ROOT / "packages/plugins" / plugin / pin["notice"]).read_bytes())]}


def package(args, output):
    sources = Sources(output, args.cache)
    revision = git(ROOT, "rev-parse", "HEAD").decode().strip()
    start = json.loads((args.evidence / "checkout.json").read_bytes())
    if start["commit"] != revision or start["tree"] != git(ROOT, "rev-parse", "HEAD^{tree}").decode().strip():
        raise ValueError("Client checkout changed during build")
    sources.add_git("client", "https://github.com/RealJosephus/mediamanager-client", revision, repo=ROOT, recurse=False)
    diff = git(ROOT, "diff", "--binary", "HEAD")
    if diff:
        sources.components["client"]["generatedChanges"] = sources.evidence("client", "post-build.patch", diff)
    shutil.copyfile(ROOT / "LICENSE", output / "LICENSE")
    sources.license("MediaManager GPL-3.0-or-later", (ROOT / "LICENSE").read_bytes())
    for name in ("pnpm-lock.yaml", "pnpm-workspace.yaml", "apps/tauri/Cargo.lock"):
        sources.lock(name, ROOT / name)
    for patch in sorted((ROOT / "patches").glob("*.patch")):
        sources.lock("patches/" + patch.name, patch)
    (output / "evidence").mkdir(exist_ok=True)
    shutil.copytree(args.evidence, output / "evidence/build")
    all_modules = {}
    programs = {}
    page_programs = {}
    for receipt in sorted((args.evidence / "vite").glob("*.json")):
        row = json.loads(receipt.read_bytes())
        if "workerProgram" in row:
            plugin = row["provider"]
            if plugin in programs:
                raise ValueError(f"Conflicting worker programs for {plugin}")
            programs[plugin] = (row["chunk"], row["workerProgram"])
            for name, hashes in row.get("pagePrograms", {}).items():
                page_programs[(plugin, name)] = hashes
        for item in row["inputs"]:
            if item["file"].startswith("packages/plugins/") and digest(ROOT / item["file"]) != item["sha256"]:
                raise ValueError(f"Plugin input changed during build: {item['file']}")
            all_modules.setdefault(item["file"], set()).add(row.get("provider", row["chunk"]))
    target = args.target
    if args.web and not all_modules:
        raise ValueError("Missing Vite chunk provenance")
    payload = Payload(args.product, target, args.variant, sources)
    plugins = payload.plugins({k: sorted(v) for k, v in all_modules.items()},
                              args.web if not target.endswith("-tv") else None, programs, page_programs)
    if not plugins:
        raise ValueError("Empty packaged plugin inventory")
    for p in (args.evidence / "desktop/licenses").rglob("*"):
        if p.is_file():
            sources.license(p.relative_to(args.evidence).as_posix(), p.read_bytes())
    texts = spdx_texts(sources)
    missing_desktop_licenses = []
    for lock in (args.evidence / "desktop").glob("*-packages.json"):
        for name, row in json.loads(lock.read_bytes()).items():
            bodies = license_expression(sources, texts, name, row.get("license"))
            if bodies or any(p.is_file() and p.stat().st_size for p in (args.evidence / "desktop/licenses" / name).rglob("*")):
                continue
            if lock.name != "msys2-packages.json" or not msys_source_licenses(sources, lock.parent, name, row):
                missing_desktop_licenses.append(name)
    if missing_desktop_licenses:
        raise ValueError("No license text for packaged desktop dependencies: " + ", ".join(missing_desktop_licenses))
    installed = npm(sources, args.store, texts)
    binaries = web_inputs(sources, target, args.web, installed, payload, texts)
    shader_sources(sources, plugins)
    hosts = {"android-quest": ["tauri-android", "tauri-quest"], "android-tv": ["android-tv"],
             "apple-tv": ["apple-tv"], "web": ["web-pwa"]}
    manifest = {"schemaVersion": 1, "clientRevision": revision, "target": target, "variant": args.variant,
                "hosts": hosts.get(target, ["tauri-" + target]),
                "build": start, "product": payload.artifact, "members": payload.files, "plugins": plugins,
                "wasmSources": binaries, "licenseTextCatalog": {"repository": "https://github.com/spdx/license-list-data", "commit": SPDX}}
    if args.web:
        manifest["frontend"] = payload.frontend(args.web, args.product, args.variant)
        metadata = json.loads(subprocess.check_output(["node", ROOT / "tools/release/wasm-metadata.mjs", args.web]))
        for name, info in metadata.items():
            if manifest["frontend"]["inputs"][name]["sha256"] != info["sha256"]:
                raise ValueError(f"WASM metadata mismatch for {name}")
        write_json(output / "evidence/wasm-binaries.json", metadata)
        for f in sorted(args.web.rglob("*")):
            if f.is_file() and (LICENSE.match(f.name) or f.name.startswith("THIRD-PARTY-NOTICES")):
                sources.license(f.relative_to(args.web).as_posix(), f.read_bytes())
    cargo_manifests = []
    if target == "web":
        manifest["webEngine"] = engine(sources, args.work, args.web, args.variants)
        images = {(args.variants / v / "config/image-id").read_text().strip() for v in ("baseline", "atomic", "simd", "64")}
        if images != {args.image.with_name("image-id").read_text().strip()}:
            raise ValueError("The archived toolchain differs from the codec build")
        shutil.copyfile(args.image, output / "source/wasm-toolchain.tar.gz")
        manifest["webEngine"]["imageId"] = images.pop()
        sources.lock("wasm-toolchain-packages.tsv", args.image.with_name("toolchain-packages.tsv"))
        with tarfile.open(args.image.with_name("toolchain-notices.tar.gz"), "r:gz") as notices:
            for entry in notices:
                if entry.isfile() or entry.islnk():
                    data = notices.extractfile(entry).read()
                    if b"\0" not in data:
                        sources.license("WASM toolchain/" + entry.name, data)
        sources.lock("libmedia/package-lock.json", args.work / "package-lock.json")
        for notice in sorted((args.work / "dist/avplayer").glob("*.LICENSE.txt")):
            sources.license("AVPlayer/" + notice.name, notice.read_bytes())
        sources.lock("libmedia/cheap/pnpm-lock.yaml", args.work / "packages/cheap/pnpm-lock.yaml")
        for label, modules, virtual in [("avplayer", args.work / "node_modules", False),
                                        ("cheap", args.work / "packages/cheap/node_modules", True)]:
            packages = npm_packages(sources, texts, modules, pnpm=virtual)
            if not packages:
                raise ValueError(f"No installed packages for {label}")
            write_json(output / "locks/libmedia" / (label + ".json"), packages)
        # npm ci uses this content-addressed cache for AVPlayer. cheap uses the archived pnpm store.
        archive_tree(args.engine_npm_cache / "_cacache", output / "source/engine-npm-cache.tar.gz")
    else:
        manifest["native"] = native(sources, payload, args.work, args.variant, target, args.evidence)
        for lock in sorted((args.work / "libdovi").glob("**/Cargo.lock")):
            if "target" not in lock.relative_to(args.work).parts:
                sources.lock(lock.relative_to(args.work).as_posix(), lock)
        cargo_manifests.extend([ROOT / "apps/tauri/Cargo.toml", args.work / "libdovi/dolby_vision/Cargo.toml"])
        if target in ANDROID:
            project = ROOT / ("apps/tv/android" if target == "android-tv" else "apps/tauri/mobile/gen/android")
            gradle(sources, Path(os.environ["GRADLE_USER_HOME"]), args.evidence, project, texts, payload)
        if target == "apple-tv":
            pods(sources, ROOT / "apps/tv/ios")
        if target.endswith("-tv"):
            sources.lock("metro-library-assets.js", ROOT / "apps/tv/.expo/library-assets.js")
            sources.lock("metro-reader-zip.cjs", ROOT / "apps/tv/.expo/reader-zip.cjs")
            for name in payload.isolates:
                receipt = json.loads((args.evidence / "hermes" / (name + ".json")).read_bytes())
                if receipt["sha256"] != plugins[name]["providerBytecode"]["sha256"]:
                    raise ValueError(f"Different Hermes bytecode in final application: {name}")
                js = ROOT / "apps/tv/.expo/danmaku" / (name + ".js")
                if digest(js) != receipt["inputSha256"]:
                    raise ValueError(f"Changed Hermes compiler input: {name}")
                sources.lock("tv-programs/" + js.name, js)
            template = ROOT / ".test-input/tv-template/expo-template-bare-minimum-58.0.37.tgz"
            shutil.copyfile(template, output / "source" / template.name)
    with tempfile.TemporaryDirectory(dir=args.cache) as temp:
        for name in ("libbitsub", "pdfjs-qcms"):
            if name in sources.components:
                part = sources.components[name]
                bare = sources.checkout(part["repository"], part["commit"])
                checkout = Path(temp) / name
                # Export the selected tree. Cargo needs the path dependencies as well as Cargo.lock.
                archive = Path(temp) / (name + ".tar")
                git(bare, "archive", "-o", str(archive), part["commit"])
                with tarfile.open(archive) as tar:
                    tar.extractall(checkout, filter="data")
                cargo_manifests.append(checkout / "Cargo.toml")
                part["cargoLock"] = sources.lock(name + "/Cargo.lock", checkout / "Cargo.lock")
        cargo_reports = cargo(sources, cargo_manifests, texts)
    manifest["offlineVerification"] = {"cargo": cargo_reports, "pnpm": verify_pnpm(sources)}
    sources.notices()
    write_json(output / "locks/sources.json", sources.components)
    write_json(output / "locks/licenses.json", sources.texts)
    shutil.copyfile(ROOT / "tools/release/restore.py", output / "restore.py")
    shutil.copyfile(ROOT / "tools/release/README.md", output / "README.md")
    manifest["sources"] = sources.components
    manifest["files"] = [record(f, output) for f in sorted(output.rglob("*")) if f.is_file()]
    write_json(output / "build-manifest.json", manifest)
    subprocess.run([os.sys.executable, "-B", output / "restore.py", "--verify"], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", choices=TARGETS)
    parser.add_argument("variant")
    for arg in ("product", "work", "evidence", "store", "cache", "out", "web", "variants", "engine-npm-cache", "image"):
        parser.add_argument("--" + arg, type=lambda s: Path(s).resolve(), required=arg not in ("web", "variants", "engine-npm-cache", "image"))
    args = parser.parse_args()
    args.cache.mkdir(parents=True, exist_ok=True)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    if args.out.exists():
        raise ValueError(f"Destination already exists: {args.out}")
    with tempfile.TemporaryDirectory(dir=args.out.parent) as temp:
        output = Path(temp) / "bundle"
        output.mkdir()
        package(args, output)
        output.rename(args.out)


if __name__ == "__main__":
    main()
