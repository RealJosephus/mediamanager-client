"""Refresh upstream shader and model inputs without overwriting hand-written ports."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
import time
from urllib.parse import quote
from urllib.request import urlopen


HERE = Path(__file__).resolve().parent
PLUGINS = HERE.parents[1] / "packages/plugins"
SHADERS = PLUGINS / "shader-pack"
MASK = PLUGINS / "mask-mediapipe-selfie"
PATCHES = {
    ("deband", "home/nand/.mpv/shaders/deband.glsl"): "glsl/Deband.glsl",
    ("anime4kWebGPU", "src/pipelines/helpers/Overlay/shaders/overlay2.wgsl"): "wgsl/overlay.wgsl",
}
PORTS = {
    "artcnn": {*(f"wgsl/ArtCNN/layer{i}.wgsl" for i in range(7)), "wgsl/ArtCNN/reconstruct.wgsl"},
    "fsr": {"wgsl/easu.wgsl", "wgsl/rcas.wgsl"},
    "deband": {"wgsl/deband.wgsl"},
}


def digest(data):
    return sha256(data).hexdigest()


def read(url):
    for attempt in range(4):
        try:
            with urlopen(url, timeout=45) as response:
                return response.read()
        except OSError:
            if attempt == 3:
                raise
            time.sleep(2**attempt)


def child(root, rel):
    target = root / rel
    if not target.resolve().is_relative_to(root.resolve()) or target.is_symlink():
        raise ValueError(f"Unsafe destination {rel}")
    return target


def save(root, files):
    for name, data in files.items():
        path = child(root, name)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)


def adapt(component, path, data):
    with TemporaryDirectory(prefix="shader-") as directory:
        root = Path(directory)
        save(root, {path: data})
        patch = HERE / (component + ".patch")
        result = subprocess.run(["git", "-c", "core.autocrlf=false", "apply", "--whitespace=nowarn", patch],
                                cwd=root, capture_output=True, text=True)
        if result.returncode:
            raise ValueError(f"Review {patch.name} against the new source\n{result.stderr}")
        return child(root, path).read_bytes()


def shaders(args):
    lock = json.loads((SHADERS / "sources.json").read_bytes())
    original = lock["sha256"]
    paths = {sha: name for name, sha in original.items()}
    if len(paths) != len(original):
        raise ValueError("Ambiguous shader file mapping")
    for path, sha in original.items():
        if digest(child(SHADERS, path).read_bytes()) != sha:
            raise ValueError(f"Unrecorded shader edits in {path}")
    sources = lock["upstream"]
    if args.component and args.component not in sources:
        raise ValueError(f"Unknown shader source {args.component}")
    files = {}
    reviewed = set()
    for component, source in sources.items():
        if args.component and component != args.component:
            continue
        revision = args.revision or source["revision"]
        if not re.fullmatch("[0-9a-f]{40}", revision) or not re.fullmatch(
                r"https://github.com/[\w.-]+/[\w.-]+", source["repository"]):
            raise ValueError(f"Unpinned shader source {component}")
        base = source["repository"].replace("github.com", "raw.githubusercontent.com") + "/" + revision + "/"
        with ThreadPoolExecutor(max_workers=5) as pool:
            jobs = {p: pool.submit(read, base + quote(p)) for p in source["sources"]}
            for name, task in jobs.items():
                data = task.result()
                expected = source["sources"][name]
                destination = paths.get(expected)
                modified = PATCHES.get((component, name))
                if not destination and not modified and component not in PORTS:
                    raise ValueError(f"Unmapped upstream file {name}")
                if digest(data) != expected:
                    if args.action == "check":
                        raise ValueError(f"Upstream hash mismatch {component}/{name}")
                    print(f"Changed input {component}/{name} {digest(data)}")
                    if not destination or destination.startswith(("glsl/", "wgsl/")):
                        reviewed.update(PORTS.get(component, set()))
                    source["sources"][name] = digest(data)
                if modified:
                    files[modified] = adapt(component, modified, data)
                elif destination:
                    files[destination] = data
        source["revision"] = revision
        print(f"{component} {revision} ({len(source['sources'])} inputs)")
    if args.action == "check" and not args.component:
        if set(files) | set().union(*PORTS.values()) != set(original):
            raise ValueError("Every shipped shader needs a pinned upstream input or an explicit port")
    if reviewed:
        print("Review dependent translations\n" + "\n".join(sorted(reviewed)))
        if args.action == "update":
            if not args.ports:
                raise ValueError("Supply --ports DIR with the reviewed translations at the listed relative paths")
            for name in reviewed:
                files[name] = child(args.ports, name).read_bytes()
                if not files[name]:
                    raise ValueError("Empty shader port " + name)
    for name, data in files.items():
        if digest(data) != original[name]:
            if args.action == "check":
                raise ValueError(f"Upstream reconstruction differs for {name}")
            print(f"Changed output {name} {digest(data)}")
            original[name] = digest(data)
    if args.action == "update":
        if len(set(original.values())) != len(original):
            raise ValueError("Update would introduce ambiguous destinations")
        files["sources.json"] = (json.dumps(lock, ensure_ascii=False, indent=2) + "\n").encode()
        save(SHADERS, files)


def model(args):
    manifest = json.loads((MASK / "model.json").read_bytes())
    url = manifest["release"]
    if not re.fullmatch(r"https://storage.googleapis.com/mediapipe-models/[^?#]+", url):
        raise ValueError("Expected a pinned MediaPipe model")
    generation = str(manifest["storageGeneration"])
    if not generation.isdecimal():
        raise ValueError("Expected a storage generation")
    model = read(url + "?generation=" + generation)
    license_text = read(manifest["licenseSource"])
    if len(model) != manifest["bytes"] or digest(model) != manifest["sha256"] or digest(license_text) != manifest["licenseSha256"]:
        raise ValueError("Model or license differs from the declared generation and SHA-256")
    files = {manifest["file"]: model, "LICENSE": license_text}
    if args.action == "update":
        save(MASK, files)
    elif args.action == "check":
        for name, data in files.items():
            if child(MASK, name).read_bytes() != data:
                raise ValueError(f"Model package differs from the upstream bytes in {name}")
    print(f"MediaPipe {generation} {digest(model)}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["check", "preview", "update"])
    parser.add_argument("--component", help="Shader source key or mediapipe")
    parser.add_argument("--revision", help="Full upstream shader commit")
    parser.add_argument("--ports", type=Path, help="Directory holding independently reviewed WGSL ports")
    args = parser.parse_args()
    if args.action == "check" and args.revision:
        parser.error("check always uses the checked-in pins")
    if args.action != "check" and (not args.component or (args.component != "mediapipe" and not args.revision)):
        parser.error("Choose one --component and supply --revision for shaders")
    if args.component == "mediapipe" and args.revision:
        parser.error("Pin the release URL, generation, digest and model shape in model.json")
    if args.component != "mediapipe":
        shaders(args)
    if args.component in (None, "mediapipe"):
        model(args)


if __name__ == "__main__":
    main()
