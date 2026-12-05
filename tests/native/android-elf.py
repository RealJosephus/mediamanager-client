"""Verify the installed Android decoder runtime and record the actual ELF segments and inputs."""
import hashlib
import json
from pathlib import Path
import re
import struct
import subprocess
import sys

work, abi, ndk, output = sys.argv[1:]
work = Path(work).resolve()
prefix = work / "install" / abi
bits, machine, page_size = {"arm64-v8a": (2, 183, 16384), "armeabi-v7a": (1, 40, 4096),
                            "x86_64": (2, 62, 16384)}[abi]


def inspect(path):
    data = path.read_bytes()
    if data[:6] != b"\x7fELF" + bytes([bits, 1]) or struct.unpack_from("<HH", data, 16) != (3, machine):
        raise ValueError(f"{path.name} is not a little-endian position-independent {abi} binary")
    if bits == 2:
        phoff, = struct.unpack_from("<Q", data, 32)
        stride, count = struct.unpack_from("<HH", data, 54)
    else:
        phoff, = struct.unpack_from("<I", data, 28)
        stride, count = struct.unpack_from("<HH", data, 42)
    loads, relro = [], []
    for i in range(count):
        at = phoff + i * stride
        if bits == 2:
            kind, flags, offset, addr, _, _, size, align = struct.unpack_from("<IIQQQQQQ", data, at)
        else:
            kind, offset, addr, _, _, size, flags, align = struct.unpack_from("<IIIIIIII", data, at)
        if kind == 1:
            if align < page_size or align & (align - 1) or (addr - offset) % align:
                raise ValueError(f"{path.name} has an incompatible LOAD segment with alignment {align}")
            loads.append((addr, addr + size, flags, align))
        elif kind == 0x6474E552:
            relro.append((addr, addr + size))
    if not loads:
        raise ValueError(f"{path.name} contains no LOAD segments")
    for start, end in relro:
        if end % page_size and any(a <= start and end < b and flags & 2 for a, b, flags, _ in loads):
            raise ValueError(f"{path.name} shares the trailing RELRO page with writable data")
    return {"path": path.relative_to(prefix).as_posix(), "sha256": hashlib.sha256(data).hexdigest(),
            "loadAlignments": [row[3] for row in loads], "relro": relro}


libraries = sorted((prefix / "lib").glob("*.so"))
expected = {"libavcodec.so", "libavdevice.so", "libavfilter.so", "libavformat.so",
            "libavutil.so", "libswresample.so", "libswscale.so"}
sources = json.loads((prefix / "share/android-sources.json").read_text())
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
