"""Verify the installed Android decoder runtime and record the actual ELF segments and inputs."""
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

work, abi, ndk, output = sys.argv[1:]
work = Path(work).resolve()
prefix = work / "install" / abi
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tools/release"))
from android_elf import inspect_elf


def inspect(path):
    data = path.read_bytes()
    return {"path": path.relative_to(prefix).as_posix(), "sha256": hashlib.sha256(data).hexdigest(),
            **inspect_elf(data, abi, path.name)}


libraries = sorted((prefix / "lib").glob("*.so"))
expected = {"libavcodec.so", "libavdevice.so", "libavfilter.so", "libavformat.so",
            "libavutil.so", "libswresample.so", "libswscale.so"}
sources = json.loads((prefix / "share/android-sources.json").read_text())
if abi in ("arm64-v8a", "x86_64"):
    mvc = json.loads(Path("apps/tauri/android/codec-dependencies.json").read_text())["edge264mvc"]
    if sources.get("edge264mvc") != mvc or not (prefix / "share/licenses/edge264mvc/LICENSE_BSD.txt").is_file():
        raise ValueError("Missing or unpinned MVC decoder or license")
expected.update({"libmpv.so", "libmediamanager_android.so", "libass.so", "libplacebo.so", "libdav1d.so", "librubberband.so",
                 "libharfbuzz.so", "libfreetype.so", "libfribidi.so", "libc++_shared.so"})
missing = expected.difference(path.name for path in libraries)
if missing:
    raise ValueError(f"Missing Android playback libraries: {sorted(missing)}")
nm = Path(ndk) / "toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-nm"
symbols = subprocess.check_output([nm, "-D", "--defined-only", prefix / "lib/libmediamanager_android.so"], text=True)
java = Path("apps/tauri/android/java/dev/mediamanager/playback/PlaybackSurface.java").read_text()
methods = set(re.findall(r"\bstatic native \w+ (\w+)\(", java))
exports = set(re.findall(r"\bJava_dev_mediamanager_playback_PlaybackSurface_(\w+)\b", symbols))
if not methods or exports != methods:
    raise ValueError(f"{abi} JNI exports differ from the Java surface: {exports ^ methods}")
revision = (prefix / "share/ffmpeg-revision").read_text().strip()
source = json.loads(Path("apps/tauri/native-sources.json").read_text())["ffmpeg"]
if revision != source["commit"] or revision != sources["ffmpeg"]["commit"]:
    raise ValueError("The Android build used a different FFmpeg revision")
if (work / "ffmpeg/.git").exists():
    checkout = subprocess.check_output(["git", "-C", str(work / "ffmpeg"), "rev-parse", "HEAD"], text=True).strip()
    if checkout != revision:
        raise ValueError("The installed FFmpeg revision differs from the checked-out source")
config = (prefix / "share/ffmpeg/build-config.h").read_text()
manifest = {"abi": abi, "source": "https://github.com/" + source["repository"], "commit": revision,
            "sources": sources,
            "jniMethods": sorted(exports),
            "ndk": re.search(r"Pkg.Revision\s*=\s*(\S+)", (Path(ndk) / "source.properties").read_text())[1],
            "configuration": re.search(r'^#define FFMPEG_CONFIGURATION "(.*)"$', config, re.M)[1],
            "files": [inspect(path) for path in [prefix / "bin/ffmpeg", *libraries]]}
report = Path(output)
report.parent.mkdir(parents=True, exist_ok=True)
report.write_text(json.dumps(manifest, indent=2) + "\n")
print(json.dumps(manifest))
