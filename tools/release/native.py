"""Collect build-system configuration and source corresponding to the installed codec prefix."""
import json
import re
import shutil
import subprocess
import tarfile
import zipfile
from pathlib import Path

from android_elf import inspect_elf
from cargo_layout import release_fingerprints
from sources import ROOT, digest, git, record, write_json

ANDROID = {"android", "android-quest", "android-tv"}
APPLE = {"ios", "apple-tv"}


def apple_sample_sources(sources, work, build):
    features = (build / "config.h").read_text().splitlines()
    if "#define HAVE_AVSAMPLEBUFFER 1" not in features or "#define HAVE_VIDEOTOOLBOX_PL 1" not in features:
        raise ValueError("Missing Apple sample or Metal video output")
    commands = json.loads((build / "compile_commands.json").read_bytes())
    driver = work / "mpv/video/out/vo_avsamplebuffer.m"
    if not any((Path(c["directory"]) / c["file"]).resolve() == driver.resolve() for c in commands):
        raise ValueError("Missing the sample driver in libmpv's compilation database")
    component = sources.components["mpv"]
    inputs = []
    with tarfile.open(sources.output / component["addedSource"]["file"], "r:gz") as overlay:
        for path in ("ios/vo_avsamplebuffer.m", "ios/ImageSample.h", "playback/apple/SamplePixels.h"):
            client = ROOT / "apps/tauri" / path
            compiled = driver.parent / client.name
            archived = overlay.extractfile(compiled.relative_to(work / "mpv").as_posix())
            if digest(compiled) != digest(client) or not archived or archived.read() != client.read_bytes():
                raise ValueError(f"The archived and compiled copies must match {path}")
            inputs.append(record(client, ROOT))
    component["sampleOutputSources"] = inputs


def apple_linked_objects(path):
    # ld can emit raw non-UTF-8 symbol names after the object table.
    objects = []
    with path.open("rb") as stream:
        for line in stream:
            if line.strip() == b"# Object files:":
                break
        for line in stream:
            if line.startswith(b"#"):
                break
            if re.match(rb"^\[\s*\d+\]\s+\S", line):
                objects.append(line.rstrip())
    if not objects:
        raise ValueError(f"Missing linker object table in {path}")
    return objects


def copy_input(sources, name, path, expected):
    sha = digest(path)
    if sha != expected:
        raise ValueError(f"{name} binary input differs from pin: {sha}")
    dest = sources.output / "source/downloads" / path.name
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(path, dest)
    return record(dest, sources.output)


def configuration(sources, work, variant, target):
    if target in ANDROID | APPLE:
        ffmpeg = work / ("build-" + variant)
        player = work / ("build-" + variant + "-player")
        directories = {p.name: p for p in player.iterdir() if (p / "meson-info").is_dir() or (p / "CMakeCache.txt").is_file()}
        cross = player / ("android.ini" if target in ANDROID else "apple.ini")
        sources.evidence("native", cross.name, cross.read_bytes())
    else:
        ffmpeg = work / "build-ffmpeg"
        directories = {p.name.removeprefix("build-"): p for p in work.glob("build-*") if (p / "meson-info").is_dir()}
    if not {"mpv", "dav1d", "libass", "rubberband"}.issubset(directories) or not any(k in directories for k in ("placebo", "libplacebo")):
        raise ValueError(f"Missing codec configuration trees: {sorted(directories)}")
    if (target in ANDROID and "mbedtls" not in directories) or (target in APPLE and "shaderc" not in directories) or (
            target in ANDROID | APPLE and "libxml2" not in directories):
        raise ValueError("Missing linked CMake codec configuration")
    options = {}
    for name, directory in sorted(directories.items()):
        files = [directory / "CMakeCache.txt"] if (directory / "CMakeCache.txt").exists() else [
            directory / "meson-info/meson-info.json", directory / "meson-info/intro-buildoptions.json", directory / "meson-private/cmd_line.txt",
            directory / "meson-info/intro-dependencies.json", directory / "meson-info/intro-compilers.json"]
        if (directory / "compile_commands.json").exists():
            files.append(directory / "compile_commands.json")
        for path in ("build.ninja", "config.h", "meson-logs/meson-log.txt"):
            if (directory / path).is_file():
                files.append(directory / path)
        options[name] = [sources.evidence("native/" + name, f.name, f.read_bytes()) for f in files]
    files = [ffmpeg / name for name in ("config.h", "config_components.h", "ffbuild/config.mak", "ffbuild/config.log")]
    flags = re.search(rb'^#define FFMPEG_CONFIGURATION "(.*)"', files[0].read_bytes(), re.M)[1].decode()
    if not {"--enable-gpl", "--enable-version3", "--enable-libxml2"}.issubset(flags.split()):
        raise ValueError(f"Unexpected FFmpeg configuration: {flags}")
    for demuxer in ("DASH", "HLS"):
        if f"#define CONFIG_{demuxer}_DEMUXER 1" not in files[1].read_text().splitlines():
            raise ValueError(f"Missing FFmpeg {demuxer} demuxer")
    options["ffmpeg"] = {"configuration": flags, "files": [sources.evidence("native/ffmpeg", f.name, f.read_bytes()) for f in files]}
    return options


def native(sources, payload, work, variant, target, evidence):
    prefix = work / "install" / variant if target in ANDROID | APPLE else work / "install"
    configs = configuration(sources, work, variant, target)
    pin_file = prefix / "share" / ("android-sources.json" if target in ANDROID else "ios-sources.json")
    if target not in ANDROID | APPLE:
        pin_file = work / "desktop-sources.json"
    sources.lock("native-sources.json", pin_file)
    pins = json.loads(pin_file.read_bytes())
    link_inputs = {}
    for name, pin in pins.items():
        url = "https://github.com/" + pin["repository"]
        built = name != "moltenvk"
        part = sources.add_git(name, url, pin["commit"], repo=work / name if built else None, worktree=built, recurse=built)
        if not built:
            part["binaryInput"] = copy_input(sources, name, work / "MoltenVK-all.tar", pin["sha256"])
            part["download"] = pin["archive"]
            repo = sources.checkout(url, pin["commit"])
            lock_dir = "ExternalRevisions/"
            deps = {}
            for path in git(repo, "ls-tree", "-r", "--name-only", pin["commit"], "--", lock_dir).decode().splitlines():
                if path.endswith("_repo_revision"):
                    dep = Path(path).name.removesuffix("_repo_revision")
                    org = {"Volk": "zeux", "cereal": "USCiLab"}.get(dep, "KhronosGroup")
                    sha = git(repo, "show", pin["commit"] + ":" + path).decode().strip()
                    deps[path] = name + "/" + dep
                    sources.add_git(deps[path], f"https://github.com/{org}/{dep}", sha, recurse=False)
            if not deps:
                raise ValueError("Missing MoltenVK external revision locks")
            part["externalRevisions"] = deps
            part["buildRecipes"] = [sources.evidence(name, f, git(repo, "show", pin["commit"] + ":" + f))
                                    for f in ("fetchDependencies", "Makefile")]
    for file in sorted((prefix / "lib").iterdir()):
        if file.is_file() and (file.suffix.lower() in (".a", ".so", ".dylib", ".lib") or ".so." in file.name):
            link_inputs[file.name] = record(file, prefix)
            if target in ANDROID and file.suffix == ".so":
                member = f"lib/{variant}/{file.name}"
                shipped = payload.native["libraries"][member]
                code = inspect_elf(file.read_bytes(), variant, file.name)["executableLoadSha256"]
                if code != shipped["executableLoadSha256"]:
                    raise ValueError(f"Different machine code in packaged {member} and playback prefix")
                link_inputs[file.name]["packagedAs"] = member
    if (prefix / "bin").is_dir():
        for file in sorted((prefix / "bin").glob("*.dll")):
            link_inputs[file.name] = record(file, prefix)
    if target in APPLE or target == "macos":
        patch = work / "mpvkit-moltenvk.patch"
        sources.components["mpv"]["patches"].append(sources.evidence("native/mpv", patch.name, patch.read_bytes()))
        build = work / ("build-" + variant + "-player/mpv" if target in APPLE else "build-mpv")
        apple_sample_sources(sources, work, build)
    if target == "macos":
        outputs = json.loads((evidence / "desktop/macos-video-outputs.json").read_bytes())
        player = link_inputs["libmpv.dylib"]
        if (outputs["inputSha256"] != player["sha256"] or
                outputs["packagedSha256"] != payload.files[outputs["packagedAs"]]["sha256"]):
            raise ValueError("The packaged libmpv differs from the signed Apple playback build")
        player.update(outputs)
    if target in {"android", "android-quest"}:
        pin = json.loads((ROOT / "apps/tauri/quest/sources.json").read_bytes())
        part = sources.add_git("openxr-loader", "https://github.com/" + pin["repository"], pin["commit"], recurse=False,
                               recipes=[".github/workflows/android.yml", "maintainer-scripts/build-aar.sh", "src/loader/CMakeLists.txt"])
        aar = ROOT / ".test-input/quest" / ("openxr-" + pin["version"] + ".aar")
        part["binaryInput"] = copy_input(sources, "OpenXR", aar, pin["sha256"])
        part["download"] = pin["archive"]
        with zipfile.ZipFile(aar) as z:
            from payload import measured
            filename = f"lib/{variant}/libopenxr_loader.so"
            original = z.read(f"jni/{variant}/libopenxr_loader.so")
            part["loaderInput"] = {**measured(original), "packagedAs": filename}
            part["prefab"] = json.loads(z.read(f"prefab/modules/openxr_loader/libs/android.{variant}/abi.json"))
            if inspect_elf(original, variant, filename)["executableLoadSha256"] != payload.native["libraries"][filename]["executableLoadSha256"]:
                raise ValueError(f"{filename} differs from the verified OpenXR loader")
    if target == "android-quest":
        depth = ROOT / ".test-input/depth-android"
        pin = json.loads((ROOT / "apps/tauri/depth/ncnn.json").read_bytes())
        part = sources.add_git("ncnn", "https://github.com/" + pin["repository"], pin["commit"], recurse=True)
        part["download"] = pin["archive"]
        part["binaryBuildSource"] = copy_input(sources, "ncnn full source", depth / pin["archive"].split("/")[-1], pin["sha256"])
        patch = ROOT / "tools/patches/ncnn-vulkan-secondary.patch"
        part["patches"] = [sources.evidence("native/ncnn", patch.name, patch.read_bytes())]
        configs["ncnn"] = [sources.evidence("native/ncnn", path, (depth / "build" / variant / path).read_bytes())
                           for path in ("CMakeCache.txt", "compile_commands.json", "build.ninja")]
        lib = depth / "install" / variant / "lib/libncnn.so"
        member = f"lib/{variant}/libncnn.so"
        if inspect_elf(lib.read_bytes(), variant, member)["executableLoadSha256"] != payload.native["libraries"][member]["executableLoadSha256"]:
            raise ValueError("The packaged ncnn differs from the Vulkan build")
        link_inputs["libncnn.so"] = {**record(lib, depth), "packagedAs": member}
    if target == "apple-tv":
        stage = ROOT / "apps/tv/modules/book-reader/apple"
        info = json.loads((stage / "source.json").read_bytes())
        archive = ROOT / ".test-input/tv-book-archive" / (info["sha256"] + ".zip")
        part = sources.components["archive-xcframework"]
        pins = dict(line.split("=", 1) for line in (sources.output / "evidence/archive-xcframework/Upstream.versions")
                    .read_text().splitlines() if line and not line.startswith("#"))
        part["linkedSources"] = []
        for key in ("LIBARCHIVE", "XZ", "ZSTD", "LZ4"):
            child = key.lower() + "-apple"
            source = sources.components[child]
            if pins[key + "_REF"] != source["commit"] or pins[key + "_REPO"].removesuffix(".git") != source["repository"]:
                raise ValueError(f"{child} differs from the XCFramework's upstream lock")
            part["linkedSources"].append(child)
        part["download"] = info["archive"]
        part["binaryInput"] = copy_input(sources, "TV archive reader", archive, info["sha256"])
        member = "libarchive.xcframework/tvos-arm64/libarchive.framework/libarchive"
        library = stage / "vendor" / member
        with zipfile.ZipFile(archive) as z:
            from payload import measured
            if digest(library) != measured(z.read(member))["sha256"]:
                raise ValueError("The linked tvOS reader slice differs from the XCFramework download")
        archs = subprocess.check_output(["xcrun", "lipo", "-archs", library], text=True).split()
        if archs != ["arm64"]:
            raise ValueError(f"Unexpected tvOS libarchive architecture: {archs}")
        link_inputs["libarchive-tvOS"] = {**record(library, stage), "architectures": archs, "component": "archive-xcframework"}
    logs = list(evidence.glob("commands-*.log"))
    if not logs or not any("cargo cinstall" in l.read_text(encoding="utf-8", errors="replace") for l in logs):
        raise ValueError("Missing native compiler invocation trace, including libdovi")
    if target in APPLE:
        maps = list(evidence.glob("*.linkmap"))
        if len(maps) != 1:
            raise ValueError(f"Expected the device application linker map in {evidence}")
        objects = apple_linked_objects(maps[0])
        if not any(b"/libmpv.a" in obj and b"vo_avsamplebuffer.m" in obj for obj in objects):
            raise ValueError(f"Missing the sample output in the linked {target} application")
        for name, item in link_inputs.items():
            archive = "libarchive.framework/libarchive" if name == "libarchive-tvOS" else name
            member = re.compile(rb"/" + re.escape(archive.encode("utf-8")) + rb"[\[(]")
            used = sum(1 for line in objects if member.search(line))
            if used:
                item["linkedObjects"] = used
        required = ["libmpv.a", "libavcodec.a", "libass.a", "libdav1d.a", "libplacebo.a", "libxml2.a"]
        if target == "apple-tv":
            required.append("libarchive-tvOS")
        for name in required:
            if not link_inputs.get(name, {}).get("linkedObjects"):
                raise ValueError(f"No {name} members in the linked {target} application")
    cargo = {}
    for root in [ROOT / "apps/tauri/target", work / "rust", work / "rust-target", work / "libdovi"]:
        if root.exists():
            for f in release_fingerprints(root):
                cargo[f.relative_to(ROOT).as_posix()] = json.loads(f.read_bytes())
    if not any("/mediamanager-" in name for name in cargo):
        raise ValueError("Missing Cargo release fingerprints for the linked host")
    write_json(sources.output / "evidence/native/cargo-release.json", cargo)
    trace = "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in logs)
    patches = [record(f, ROOT) for f in sorted((ROOT / "tools/patches").glob("*.patch")) if "/" + f.name in trace]
    return {"buildOptions": configs, "linkInputs": link_inputs, "clientPatchInputs": patches, **payload.native}
