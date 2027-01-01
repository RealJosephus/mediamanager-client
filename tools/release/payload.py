"""Measure the distribution after linking, stripping and packaging."""
import base64
import hashlib
import json
import os
import plistlib
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

from android_elf import inspect_elf
from cargo_layout import asset_directories
from sources import ROOT, LICENSE, archive_tree, digest, record


def measured(data):
    return {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def worker_programs(web, programs, expected):
    if set(programs) != set(expected):
        raise ValueError("Worker program inventory differs from the plugin manifests")
    output = {}
    for plugin, (name, sha) in programs.items():
        if not re.fullmatch(r"[a-f0-9]{64}", sha) or name != f"assets/provider-{sha}.js":
            raise ValueError(f"Invalid worker program file for {plugin}")
        entry = web / name
        if entry.is_symlink() or not entry.is_file() or digest(entry) != sha:
            raise ValueError(f"Missing or changed worker program for {plugin}")
        output[plugin] = record(entry, web)
    shipped = {p.relative_to(web).as_posix() for p in (web / "assets").glob("provider-*.js")
               if re.fullmatch(r"provider-[a-f0-9]{64}\.js", p.name)}
    if shipped != {entry["file"] for entry in output.values()}:
        raise ValueError("Unregistered provider scripts in the player")
    return output


def viewport_assets(web, packages, page_programs=None):
    compiled = dict(page_programs or {})
    output = {}
    expected = set()
    for plugin, (directory, manifest) in packages.items():
        names = {path for rule in manifest.get("webMatches", []) for key in ("cssAssets", "jsAssets")
                 for path in rule.get(key, [])}
        for path in sorted(names):
            source = directory / path
            if (path not in manifest.get("assets", []) or source.is_symlink() or
                    source.resolve() != source.absolute() or not source.resolve().is_relative_to(directory.resolve())):
                raise ValueError(f"Invalid page asset for {plugin}")
            data = source.read_bytes().decode("utf-8-sig").encode("utf-8")
            info = measured(data)
            receipt = compiled.pop((plugin, path), None)
            if receipt is not None:
                if (not path.endswith((".js", ".mjs")) or info["sha256"] != receipt["input"]
                        or not re.fullmatch(r"[a-f0-9]{64}", receipt["output"])):
                    raise ValueError(f"Invalid page program for {plugin}")
                info = {"inputSha256": info["sha256"], "sha256": receipt["output"]}
            name = f"assets/page-{info['sha256']}.txt"
            entry = web / name
            if entry.is_symlink() or not entry.is_file() or digest(entry) != info["sha256"]:
                raise ValueError(f"Missing or changed page asset for {plugin}")
            if receipt is not None:
                info["bytes"] = entry.stat().st_size
            expected.add(name)
            output.setdefault(plugin, []).append({"source": f"{plugin}/{path}", "webFile": name, **info})
    shipped = {p.relative_to(web).as_posix() for p in (web / "assets").glob("page-*.txt")}
    if compiled or shipped != expected:
        raise ValueError("Unregistered page assets in the player")
    return output


def tv_programs(bundle, metro, packages, images):
    """Match each Metro registration to its full packaged manifest and isolated image."""
    assets = {}
    decoder = json.JSONDecoder()
    for match in re.finditer(r'manifest: JSON\.parse\(', metro):
        serialized, end = decoder.raw_decode(metro, match.end())
        manifest = json.loads(serialized)
        plugin = manifest["id"]
        if plugin not in images or plugin in assets or manifest != packages[plugin][1]:
            raise ValueError(f"Unexpected TV plugin manifest for {plugin}")
        image = images[plugin]
        reference = './danmaku/' + hashlib.sha256(image).hexdigest() + '.bundle.js'
        if (not metro.startswith('), bytecode: () => require("' + reference + '")', end)
                or f'/{plugin}/{manifest["entry"]}"' in metro):
            raise ValueError(f"Invalid isolated Metro registration for {plugin}")
        # Hermes stores a localized JSON string in its entirety as UTF-16.
        # A standalone ASCII identifier elsewhere in the bundle proves nothing.
        encoding = "ascii" if serialized.isascii() else "utf-16le"
        literal = serialized.encode(encoding)
        if literal not in bundle:
            raise ValueError(f"Missing packaged TV manifest for {plugin}")
        if image[:12] != bundle[:12] or base64.b64encode(image) not in bundle:
            raise ValueError(f"Missing isolated TV bytecode for {plugin}")
        assets[plugin] = {"encoding": "base64", **measured(image),
                          "manifestLiteral": {"encoding": encoding, **measured(literal)}}
    if images.keys() != assets.keys():
        raise ValueError("TV plugin catalog differs from the compiled inventory")
    return assets


class Payload:
    def __init__(self, path, target, abi, sources):
        self.target = target
        self.sources = sources
        self.files = {}
        self.embedded = {}
        self.model_graphs = []
        self.depth = []
        self.native = {}
        self.tv_bundle = None
        plugins = ROOT / "packages/plugins"
        self.packages = {p.parent.name: (p.parent, json.loads(p.read_bytes())) for p in sorted(plugins.glob("*/manifest.json"))}
        self.hooks = {f"{name}/{asset}": (directory / asset).read_bytes()
                      for name, (directory, manifest) in self.packages.items() if manifest["slot"] == "video-shader"
                      for asset in manifest.get("assets", []) if asset.endswith(".glsl")}
        self.isolates = {}
        if target.endswith("-tv"):
            builds = ROOT / "apps/tv/.expo/danmaku"
            for name, (_, manifest) in self.packages.items():
                if manifest["slot"] in ("source", "video-shader", "playback-filter", "danmaku", "video-mask"):
                    self.isolates[name] = (builds / f"{name}.hbc").read_bytes()
        dest = sources.output / "product"
        dest.mkdir()
        if path.suffix == ".apk":
            if target not in ("android-quest", "android", "android-tv"):
                raise ValueError(f"Unexpected APK for {target}")
            final = dest / path.name
            shutil.copyfile(path, final)
            self.apk(final, abi)
        else:
            if not path.is_dir():
                raise ValueError(f"Expected a built distribution directory: {path}")
            if target in ("ios", "apple-tv", "macos"):
                plist = path / ("Contents/Info.plist" if target == "macos" else "Info.plist")
                meta = plistlib.loads(plist.read_bytes())
                binary = path / ("Contents/MacOS" if target == "macos" else "") / meta["CFBundleExecutable"]
                sdk = {"ios": "IOS", "apple-tv": "TVOS", "macos": "MACOS"}[target]
                build = subprocess.check_output(["xcrun", "vtool", "-show-build", binary], text=True)
                if not re.search(rf"(?m)^\s*platform\s+{sdk}$", build):
                    raise ValueError(f"Unexpected SDK for {binary}: {build}")
                self.native["machO"] = {"executable": binary.relative_to(path).as_posix(), "build": build,
                                        "architectures": subprocess.check_output(["xcrun", "lipo", "-archs", binary], text=True).split()}
                if "arm64" not in self.native["machO"]["architectures"]:
                    raise ValueError(f"Missing arm64 executable in {path}")
                if target == "apple-tv" and not (path / "main.jsbundle").is_file():
                    raise ValueError("Missing TV Hermes bundle")
            for file in sorted(path.rglob("*")):
                rel = file.relative_to(path).as_posix()
                if file.is_symlink():
                    self.files[rel] = {"symlink": file.readlink().as_posix()}
                elif file.is_file():
                    self.inspect(rel, file.read_bytes())
            if target == "linux":
                binary = path / "usr/bin/mediamanager-desktop"
                header = subprocess.check_output(["readelf", "-h", binary], text=True)
                if "ELF64" not in header or "X86-64" not in header:
                    raise ValueError(f"Incorrect Linux executable architecture: {header}")
                self.native["elfHeader"] = header
            elif target == "windows":
                with (path / "mediamanager-desktop.exe").open("rb") as binary:
                    binary.seek(0x3c)
                    binary.seek(struct.unpack("<I", binary.read(4))[0])
                    if binary.read(6) != b"PE\0\0\x64\x86":
                        raise ValueError("Expected an AMD64 PE executable")
                    self.native["peMachine"] = 0x8664
            final = dest / (path.name + ".tar.gz")
            # Preserve the enclosing .app directory for LaunchServices and Xcode.
            archive_tree(path.parent, final, [path, *path.rglob("*")])
        self.artifact = record(final, sources.output)
        if target != "web":
            missing = self.hooks.keys() - self.embedded.keys()
            if missing:
                raise ValueError(f"Native player is missing shader inputs: {sorted(missing)}")
            if not any(entries for _, entries in self.model_graphs):
                raise ValueError("Missing packaged native video-mask catalog")
            with tempfile.TemporaryDirectory(dir=sources.cache) as temp:
                root = Path(temp)
                subprocess.run([sys.executable, "-B", ROOT / "apps/tauri/playback/mask/catalog.py", plugins, root], check=True)
                for catalog, _ in self.model_graphs:
                    prefix = catalog.removesuffix("catalog.json")
                    for f in root.iterdir():
                        if self.files[prefix + f.name]["sha256"] != digest(f):
                            raise ValueError(f"Native mask resource differs from independent compilation: {prefix}{f.name}")
        if target.endswith("-tv") and not self.tv_bundle:
            raise ValueError("Missing the production TV Hermes bundle")
        if self.isolates.keys() - self.embedded.keys():
            raise ValueError("TV bytecode does not include each compiled provider")

    def inspect(self, name, data):
        if name in self.files:
            raise ValueError(f"Duplicate packaged member: {name}")
        self.files[name] = measured(data)
        if "widevinecdm" in Path(name).name.lower():
            raise ValueError(f"Unexpected proprietary binary: {name}")
        if (LICENSE.match(Path(name).name) or "Licenses/" in name or "licenses/" in name
                or name.endswith(("THIRD-PARTY-NOTICES.md", "MediaManager-Licenses.txt", "/NOTICES.txt"))):
            if b"\x00" not in data and not name.endswith(".json"):
                self.sources.license("product/" + name, data)
        if name.endswith("VideoMasks/catalog.json"):
            self.model_graphs.append((name, json.loads(data)))
        if name.endswith("/spatial-depth/catalog.json") or name == "spatial-depth/catalog.json":
            self.depth.append((name, json.loads(data)))
        if self.target != "web" and (Path(name).suffix in ("", ".so", ".exe", ".dylib", ".dll") and len(data) > 4):
            for key, raw in self.hooks.items():
                if raw in data:
                    self.embedded[key] = {"in": name, **measured(raw)}
        if name in ("main.jsbundle", "assets/index.android.bundle"):
            if data[:8] != bytes.fromhex("c61fbc03c103191f"):
                raise ValueError(f"{name} is not Hermes bytecode")
            self.tv_bundle = name
            self.native["hermesBundle"] = {"file": name, "version": struct.unpack_from("<I", data, 8)[0], **measured(data)}
            metro = (ROOT / "apps/tv/.expo/library-assets.js").read_text(encoding="utf-8")
            for plugin, entry in tv_programs(data, metro, self.packages, self.isolates).items():
                self.embedded[plugin] = {"in": name, **entry}

    def frontend(self, web, product, abi):
        inputs = {f.relative_to(web).as_posix(): record(f, web) for f in sorted(web.rglob("*")) if f.is_file()}
        if self.target in ("web", "android-tv"):
            prefix = "assets/reader/" if self.target == "android-tv" else ""
            packaged = {name.removeprefix(prefix) for name in self.files if name.startswith(prefix)}
            if packaged != inputs.keys():
                raise ValueError(f"Different packaged frontend inventory: {sorted(packaged ^ inputs.keys())}")
            for name, info in inputs.items():
                if self.files[prefix + name]["sha256"] != info["sha256"]:
                    raise ValueError(f"Packaged frontend differs from build: {name}")
            return {"directory": prefix or ".", "inputs": inputs}
        if product.suffix == ".apk":
            binary = f"lib/{abi}/libmediamanager_mobile.so"
            with zipfile.ZipFile(product) as apk:
                data = apk.read(binary)
        else:
            binary = self.native.get("machO", {}).get("executable", "usr/bin/mediamanager-desktop"
                                                      if self.target == "linux" else "mediamanager-desktop.exe")
            data = (product / binary).read_bytes()
        crate = "mediamanager-mobile" if self.target in ("android", "android-quest", "ios") else "mediamanager-desktop"
        workspace = ROOT / "apps/tauri"
        cargo = json.loads(subprocess.check_output(["cargo", "metadata", "--locked", "--format-version", "1",
                                                   "--no-deps", "--manifest-path", workspace / "Cargo.toml"]))
        dirs = list(asset_directories(cargo, crate))
        if not dirs:
            raise ValueError(f"No Tauri release assets for {crate} in {cargo.get('build_directory', cargo['target_directory'])}")
        packed = json.loads(subprocess.check_output(["node", ROOT / "tools/release/embedded-ui.mjs", web, *dirs], input=data))
        return {"in": binary, "inputs": {name: {**info, "embedded": packed[name]} for name, info in inputs.items()}}

    def apk(self, path, abi):
        libraries = {}
        with zipfile.ZipFile(path) as apk, path.open("rb") as stream:
            for member in apk.infolist():
                if member.is_dir():
                    continue
                name = member.filename
                data = apk.read(member)
                self.inspect(name, data)
                if not re.fullmatch(r"lib/[^/]+/[^/]+\.so", name):
                    continue
                if name.split("/")[1] != abi:
                    raise ValueError(f"Unexpected Android ABI in {name}")
                elf = inspect_elf(data, abi, name)
                stream.seek(member.header_offset)
                header = stream.read(30)
                if header[:4] != b"PK\x03\x04":
                    raise ValueError(f"Bad ZIP local header: {name}")
                name_bytes, extra_bytes = struct.unpack_from("<HH", header, 26)
                offset = member.header_offset + 30 + name_bytes + extra_bytes
                if member.compress_type == zipfile.ZIP_STORED and offset % elf["requiredPageSize"]:
                    raise ValueError(f"Misaligned stored native library: {name} at {offset}")
                libraries[name] = {**elf, "zipOffset": offset, "zipCompression": member.compress_type, **measured(data)}
                readelf = Path(os.environ["ANDROID_NDK_ROOT"]) / "toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-readelf"
                report = subprocess.check_output([readelf, "--dynamic-table", "--notes", "--string-dump=.comment", "-"], input=data)
                libraries[name]["dynamicLinkReport"] = self.sources.evidence("android-elf", name + ".txt", report)
        required = ["libmpv.so", "libmediamanager_android.so", "libavcodec.so", "libdav1d.so", "libass.so", "libplacebo.so"]
        if self.target == "android-tv":
            required.append("libtvdanmaku.so")
            if "assets/reader/readers/archive/libarchive.wasm" not in self.files:
                raise ValueError("Missing packaged Android TV reader")
        else:
            required += ["libmediamanager_mobile.so", "libopenxr_loader.so", "libmediamanager_quest.so"]
            if abi == "arm64-v8a":
                required += ["libncnn.so", "libmediamanager_depth.so"]
                if not self.depth:
                    raise ValueError("Missing spatial depth catalog in Quest package")
        missing = {f"lib/{abi}/{name}" for name in required} - libraries.keys()
        if missing:
            raise ValueError(f"Missing packaged native libraries: {sorted(missing)}")
        self.native.update(abi=abi, libraries=libraries)

    def plugins(self, modules, web, programs, page_programs=None):
        plugins = {}
        workers = {}
        pages = viewport_assets(web, self.packages, page_programs) if web else {}
        index = json.loads((web / "plugins/assets.json").read_bytes()) if web else []
        if web:
            expected = {name for name, (_, manifest) in self.packages.items() if manifest["slot"] != "spatial-depth"}
            workers = worker_programs(web, programs, expected)
            actual = {f.relative_to(web).as_posix() for f in (web / "plugins").rglob("*") if f.is_file()}
            if set(index) != actual - {"plugins/assets.json"}:
                raise ValueError("Web plugin inventory differs from the built files")
            depth = web / "spatial-depth/catalog.json"
            worker_catalog = json.loads(depth.read_bytes())
            for manifest in worker_catalog:
                directory, original = self.packages[manifest["id"]]
                path = "spatial-depth/" + manifest["id"] + "/" + manifest["entry"]
                if original != manifest or digest(web / path) != digest(directory / manifest["entry"]):
                    raise ValueError(f"The embedded spatial depth provider changed: {path}")
        for plugin, (directory, manifest) in self.packages.items():
            item = {"version": manifest["version"], "slot": manifest["slot"], "assets": pages.get(plugin, [])}
            for file in sorted(directory.rglob("*")):
                if not file.is_file():
                    continue
                rel = file.relative_to(directory).as_posix()
                key = f"{plugin}/{rel}"
                webpath = "plugins/" + key
                if webpath in index:
                    if digest(web / webpath) != digest(file):
                        raise ValueError(f"Shipped plugin asset differs from source: {webpath}")
                    item["assets"].append({"webFile": webpath, **measured(file.read_bytes())})
                if key in self.embedded:
                    item["assets"].append({"source": key, **self.embedded[key]})
                build_input = file.relative_to(ROOT).as_posix()
                if build_input in modules:
                    item["assets"].append({"source": key, "sha256": digest(file), "chunks": modules[build_input]})
            if plugin in self.embedded:
                item["providerBytecode"] = self.embedded[plugin]
            if plugin in workers:
                item["workerEntry"] = workers[plugin]
            if web and manifest in worker_catalog:
                name = "spatial-depth/" + plugin + "/" + manifest["entry"]
                item["workerEntry"] = record(web / name, web)
            for catalog, entries in self.model_graphs:
                for entry in entries:
                    if entry["plugin"] != plugin:
                        continue
                    parent = catalog.rsplit("catalog.json", 1)[0]
                    graph = parent + entry["sha256"] + ".glsl"
                    if self.files[graph]["sha256"] != entry["sha256"]:
                        raise ValueError(f"Native graph differs from catalog: {graph}")
                    item.setdefault("compiledModels", []).append({"file": graph, **entry})
            for catalog, entries in self.depth:
                if manifest not in entries:
                    continue
                prefix = catalog.removesuffix("catalog.json") + plugin + "/"
                for member, info in self.files.items():
                    if member.startswith(prefix):
                        if digest(directory / member.removeprefix(prefix)) != info["sha256"]:
                            raise ValueError(f"Spatial depth asset differs from source: {member}")
                        item["assets"].append({"file": member, **info})
                if self.target == "android-quest":
                    missing = {prefix + f for f in ["manifest.json", manifest["entry"], *manifest["assets"]]} - self.files.keys()
                    if missing:
                        raise ValueError(f"Incomplete Quest provider: {sorted(missing)}")
            if not item["assets"] and not any(k in item for k in ("compiledModels", "providerBytecode", "workerEntry")):
                continue
            item["manifest"] = record(directory / "manifest.json", ROOT)
            texts = []
            for file in sorted(directory.iterdir()):
                if file.is_file() and LICENSE.match(file.name):
                    texts.append(self.sources.license(plugin + "/" + file.name, file.read_bytes()))
            item["licenses"] = texts or [self.sources.license("MediaManager", (ROOT / "LICENSE").read_bytes())]
            model = directory / "model.json"
            if model.is_file():
                desc = json.loads(model.read_bytes())
                # A bundler input can become a compiled graph or descriptor. Only
                # count weights recovered from a file in the final UI or native package.
                shipped = {f.get("sha256") for f in self.files.values()}
                shipped.update(f["sha256"] for f in item["assets"] if "webFile" in f)
                if "file" in desc:
                    source = directory / desc["file"]
                    if (source.stat().st_size != desc["bytes"] or digest(source) != desc["sha256"]
                            or digest(directory / "LICENSE") != desc["licenseSha256"]):
                        raise ValueError(f"Model attribution or weights mismatch: {plugin}")
                    item["bundledModelFiles"] = [desc["file"]] if desc["sha256"] in shipped else []
                # Descriptors may refer to explicit downloads. Identify distribution status from the actual bytes.
                item["model"] = desc
                if "ncnn" in desc:
                    if digest(directory / desc["licenseAsset"]) != desc["licenseSha256"]:
                        raise ValueError(f"Model attribution differs from the descriptor: {plugin}")
                    item["bundledModelFiles"] = [s["file"] for s in [desc["ncnn"]["graph"], desc["ncnn"]["weights"], *desc["artifacts"].values()]
                                                  if s["sha256"] in shipped]
            shader_sources = directory / "sources.json"
            if shader_sources.is_file():
                pins = json.loads(shader_sources.read_bytes())
                for asset, sha in pins.get("sha256", {}).items():
                    if digest(directory / asset) != sha:
                        raise ValueError(f"Shader differs from pinned input: {plugin}/{asset}")
                item["sources"] = pins["upstream"]
            plugins[plugin] = item
        return plugins
