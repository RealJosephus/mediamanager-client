import json
import os
import shlex
import subprocess
import sys
from pathlib import Path

NATIVE_NOTICE_MARKER = b"\n\n--- MediaManager Native Playback Licenses ---\n"


def quote_xcode_flag(token: str) -> str:
    if any(ch in token for ch in ' \t"$'):
        return '"' + token.replace('\\', '\\\\').replace('"', '\\"') + '"'
    return token


install, project = map(Path, sys.argv[1:])
flags = {}
notices = {}
for sdk in ("appletvos", "appletvsimulator"):
    prefix = (install / sdk).resolve()
    if not (prefix / "lib/libmediamanager_ios.a").is_file():
        continue
    environment = {**os.environ, "PKG_CONFIG_PATH": "", "PKG_CONFIG_LIBDIR": str(prefix / "lib/pkgconfig")}
    mpv = subprocess.check_output(["pkg-config", "--static", "--libs", "mpv"], env=environment, text=True)
    link_args = ["-L" + str(prefix / "lib"), "-lmediamanager_ios", "-framework", "CFNetwork",
                 "-framework", "Network", "-framework", "Security", *shlex.split(mpv)]
    flags[f"OTHER_LDFLAGS[sdk={sdk}*]"] = "$(inherited) " + " ".join(quote_xcode_flag(arg) for arg in link_args)
    common = set.intersection(*(set(subprocess.check_output(
        ["xcrun", "lipo", "-archs", prefix / "lib" / archive], text=True).split())
        for archive in ("libmediamanager_ios.a", "libmpv.a", "libavcodec.a")))
    if not common:
        raise SystemExit(f"The Rust and media libraries have no common architecture for {sdk}")
    flags[f"ARCHS[sdk={sdk}*]"] = " ".join(sorted(common))
    license_dir = prefix / "share/licenses"
    manifest = prefix / "share/ios-sources.json"
    for package in json.loads(manifest.read_text()):
        if not any(path.is_file() for path in (license_dir / package).glob("*")):
            raise SystemExit(f"Missing {sdk} license for {package}")
    for file in sorted([manifest, *license_dir.rglob("*")]):
        if file.is_file():
            path = file.relative_to(prefix / "share").as_posix()
            body = file.read_bytes()
            if notices.setdefault(path, body) != body:
                raise SystemExit(f"Conflicting Apple SDK notices for {path}")
if not flags:
    raise SystemExit(f"Build an Apple TV playback SDK and Rust bridge in {install}")
(project / "PlaybackLinkFlags.json").write_text(json.dumps(flags, indent=2) + "\n")
bundle_path = project / "MediaManager-Licenses.txt"
base = bundle_path.read_bytes() if bundle_path.exists() else b""
if NATIVE_NOTICE_MARKER in base:
    base = base.split(NATIVE_NOTICE_MARKER, 1)[0]
native_section = b"".join(b"\n\n" + name.encode() + b"\n" + body for name, body in sorted(notices.items()))
bundle_path.write_bytes(base + NATIVE_NOTICE_MARKER + native_section.lstrip(b"\n"))
