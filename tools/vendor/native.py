"""Replay each build script's patch order against pinned or candidate source files."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import quote

from plugins import read, save

TOOLS = Path(__file__).resolve().parents[1]
ROOT = TOOLS.parent
TAURI = ROOT / "apps/tauri"
ENGINE = ROOT / "packages/libmedia-custom"
SCRIPTS = {
    "linux": ["build-native-linux-deps", "build-native-linux"],
    "windows": ["build-native-windows"],
    "macos": ["build-native-macos"],
    "android": ["build-android-ffmpeg", "build-android-player"],
    "apple": ["build-ios-ffmpeg", "build-ios-player"],
    "depth": ["build-ncnn-android"],
}


def catalog():
    pins = {}
    for location in ("native-sources.json", "codec-dependencies.json", "android/codec-dependencies.json"):
        for name, info in json.loads((TAURI / location).read_bytes()).items():
            pins[name] = (info["repository"], info["commit"], TAURI / location)
    depth = json.loads((TAURI / "depth/ncnn.json").read_bytes())
    pins["ncnn"] = (depth["repository"], depth["commit"], TAURI / "depth/ncnn.json")
    engine = json.loads((ENGINE / "engine.json").read_bytes())
    pins["libmedia"] = (engine["repository"], engine["branch"], ENGINE / "engine.json")
    return pins


def platform_patches():
    # Keep one source of truth for the production order, including shell brace lists.
    local = {p.name: p for p in (TOOLS / "patches").glob("*.patch")}
    plans = {}
    seen = set()
    for platform, scripts in SCRIPTS.items():
        plan = plans[platform] = {}
        for script in scripts:
            text = (TOOLS / (script + ".sh")).read_text(encoding="utf-8")
            for name in re.findall(r"[\w-]+(?:\{[\w,-]+\})?\.patch|patch-mpv-moltenvk\.sh", text):
                if name == "patch-mpv-moltenvk.sh":
                    plan.setdefault("mpv", []).extend([None, local["mpv-moltenvk-resize.patch"]])
                    seen.add("mpv-moltenvk-resize.patch")
                    continue
                group = re.search(r"\{([\w,-]+)\}", name)
                names = [name.replace(group[0], part) for part in group[1].split(",")] if group else [name]
                for patch in names:
                    if patch not in local:
                        continue
                    target = plan.setdefault(patch.split("-")[0], [])
                    if local[patch] not in target:
                        target.append(local[patch])
                    seen.add(patch)
    if local.keys() - seen:
        raise ValueError(f"Unassigned build patches: {local.keys() - seen}")
    return plans


def moltenvk():
    script = (TOOLS / "patch-mpv-moltenvk.sh").read_text(encoding="utf-8")
    commit = re.search(r"^upstream=([0-9a-f]{40})$", script, re.M)[1]
    expected = re.search(r"^patch_sha=([0-9a-f]{64})$", script, re.M)[1]
    url = re.search(r'"(https://raw\.githubusercontent\.com/mpvkit/MPVKit/[^"]+\.patch)"', script)[1]
    data = read(url.replace("$upstream", commit))
    if sha256(data).hexdigest() != expected:
        raise ValueError("MPVKit patch digest mismatch")
    return data


def inputs(patches):
    def strip_prefix(path):
        # Match git apply -p1. MPVKit uses forkSrcPrefix and forkDstPrefix.
        _, separator, name = path.decode().partition("/")
        if not separator or name.startswith("/") or ".." in name.split("/"):
            raise ValueError(f"Unexpected patch member {path!r}")
        return name

    created, needed = set(), set()
    for _, data in patches:
        for old, new in re.findall(rb"^--- ([^\t\n]+).*?\n\+\+\+ ([^\t\n]+)", data, re.M):
            if old == b"/dev/null":
                created.add(strip_prefix(new))
            else:
                name = strip_prefix(old)
                if name not in created:
                    needed.add(name)
    if not needed:
        raise ValueError("No patch inputs identified")
    return needed


def replay(component, pin, plans, revision):
    repository, original, manifest = pin
    if component == "libmedia" and not revision:
        revision = subprocess.check_output(["node", ROOT / "packages/libmedia-custom/player-build.mjs"], text=True).strip()
    revision = revision or original
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repository) or not re.fullmatch("[0-9a-f]{40}", revision):
        raise ValueError("Expected repository and full Git commit")
    print(f"{component} {repository}@{revision} from {manifest.relative_to(ROOT)}", flush=True)
    if component == "libmedia":
        read(f"https://raw.githubusercontent.com/{repository}/{revision}/packages/avplayer/src/AVPlayer.ts")
        return
    kit = moltenvk() if component == "mpv" else None
    matrix = {}
    for platform, plan in plans.items():
        if component in plan:
            patches = [(p.name, p.read_bytes()) if p else ("MPVKit", kit) for p in plan[component]]
            matrix[platform] = (inputs(patches), patches)
    names = set().union(*(files for files, _ in matrix.values()))
    with ThreadPoolExecutor(max_workers=5) as pool:
        jobs = {p: pool.submit(read, f"https://raw.githubusercontent.com/{repository}/{revision}/{quote(p)}") for p in names}
        sources = {}
        for path, task in jobs.items():
            try:
                sources[path] = task.result()
            except OSError as error:
                raise ValueError(f"Missing patch input {repository}@{revision}/{path}") from error
    failures = []
    for platform, (files, patches) in matrix.items():
        with TemporaryDirectory(prefix="native-source-") as directory:
            dest = Path(directory)
            save(dest, {p: sources[p] for p in files})
            for name, data in patches:
                command = ["git", "-c", "core.autocrlf=false", "apply", "--whitespace=nowarn"]
                if name == "MPVKit":
                    command.append("--ignore-space-change")
                result = subprocess.run(command, input=data, cwd=dest, capture_output=True)
                if result.returncode:
                    reverse = subprocess.run([*command, "--reverse", "--check"], input=data, cwd=dest, capture_output=True)
                    reason = "already integrated, review removal" if not reverse.returncode else result.stderr.decode(errors="replace")
                    failures.append(f"{platform} {name} {reason}")
                    break
            else:
                print(platform, " ".join(name for name, _ in patches))
    if failures:
        raise ValueError("\n".join(failures))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["list", "check", "preview"])
    parser.add_argument("--component")
    parser.add_argument("--revision")
    args = parser.parse_args()
    plans, pins = platform_patches(), catalog()
    components = sorted({"libmedia"}.union(*(p.keys() for p in plans.values())))
    if args.component and args.component not in components:
        parser.error("Choose one of " + ", ".join(components))
    if (args.action == "preview") != bool(args.revision) or (args.revision and not args.component):
        parser.error("Use preview --component NAME --revision COMMIT to test a candidate")
    for name in [args.component] if args.component else components:
        if args.action == "list":
            repo, commit, file = pins[name]
            print(name, repo, commit, file.relative_to(ROOT))
        else:
            replay(name, pins[name], plans, args.revision)


if __name__ == "__main__":
    main()
