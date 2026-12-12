"""Reproduce the Wry Cargo override from its published crate and a small patch series."""

import argparse
import difflib
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile
import tomllib
from urllib.request import urlopen


ROOT = Path(__file__).resolve().parents[2]
TREE = ROOT / "vendor/wry"
SERIES = ROOT / "vendor/wry-patches"
PIN = SERIES / "series.json"
DESKTOP = ROOT / "apps/tauri/desktop/Cargo.toml"
REQUIRED = {"Cargo.toml", "build.rs", "README.md", "LICENSE-APACHE", "LICENSE-MIT", "LICENSE.spdx"}
VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+")


def fetch(version, checksum, local):
    if not VERSION.fullmatch(version) or not re.fullmatch("[0-9a-f]{64}", checksum):
        raise ValueError("Expected a release version and a full SHA-256 digest")
    name = f"wry-{version}.crate"
    cargo = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo"))
    cached = next((cargo / "registry/cache").glob("index.crates.io-*/" + name), None)
    if local or cached:
        contents = (local or cached).read_bytes()
    else:
        with urlopen("https://static.crates.io/crates/wry/" + name, timeout=60) as response:
            contents = response.read()
    if hashlib.sha256(contents).hexdigest() != checksum:
        raise ValueError(f"{name} checksum mismatch")
    return contents


def safe(name):
    if not name or "\\" in name or ":" in name or any(s in ("", ".", "..") for s in name.split("/")):
        raise ValueError(f"Unsafe path {name!r}")
    return name


def without_examples(data):
    # Only the library is shipped. Preserve the normalized Cargo dependencies,
    # including target sections and all features, exactly as published.
    before = tomllib.loads(data.decode())
    before.pop("example", None)
    result = re.sub(rb"(?ms)^\[\[example\]\]\n.*?(?=^\[|\Z)", b"", data)
    if tomllib.loads(result.decode()) != before:
        raise ValueError("Unexpected Cargo manifest layout")
    return result


def upstream(version, archive):
    files = {}
    prefix = f"wry-{version}/"
    with tarfile.open(fileobj=io.BytesIO(archive), mode="r:gz") as crate:
        for member in crate:
            if member.isdir():
                continue
            if not member.isfile() or not member.name.startswith(prefix):
                raise ValueError(f"Unexpected crate member {member.name}")
            path = safe(member.name[len(prefix):])
            if not path.startswith("src/") and path not in REQUIRED:
                continue
            if path in files:
                raise ValueError(f"Duplicate crate member {path}")
            files[path] = crate.extractfile(member).read().replace(b"\r\n", b"\n")
    if not REQUIRED <= files.keys() or "src/lib.rs" not in files:
        raise ValueError("Missing source or license files")
    cargo = tomllib.loads(files["Cargo.toml"].decode())["package"]
    if (cargo["name"], cargo["version"]) != ("wry", version):
        raise ValueError("Wry package identity mismatch")
    files["Cargo.toml"] = without_examples(files["Cargo.toml"])
    return files


def snapshot(directory):
    files = {}
    for path in directory.rglob("*"):
        if path.is_symlink():
            raise ValueError(f"Unexpected symbolic link {path}")
        name = path.relative_to(directory).as_posix()
        if path.is_file() and (directory != TREE or name != "PROVENANCE.md"):
            files[name] = path.read_bytes().replace(b"\r\n", b"\n")
    return files


def differences(before, after):
    return sorted(k for k in before.keys() | after.keys() if before.get(k) != after.get(k))


def write(directory, files):
    for name, data in files.items():
        path = directory / safe(name)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)


def record(original, current, series):
    if not isinstance(series, dict) or any(
        not re.fullmatch(r"[a-z0-9][a-z0-9-]*\.patch", name) or not isinstance(files, list) or not files
        for name, files in series.items()
    ):
        raise ValueError("Expected a mapping of patch filenames to nonempty source path lists")
    changed = differences(original, current)
    claimed = [name for group in series.values() for name in group]
    if sorted(claimed) != changed:
        raise ValueError(f"Assign each modified file to exactly one patch in {PIN}. Actual changes: {changed}")
    patches = {}
    for patch, names in series.items():
        lines = []
        for name in names:
            if not safe(name).startswith("src/"):
                raise ValueError(f"Only source files belong in the patch series: {name}")
            old = original.get(name, b"").decode().splitlines(keepends=True)
            new = current.get(name, b"").decode().splitlines(keepends=True)
            lines.append(f"diff --git a/{name} b/{name}\n")
            if name not in original:
                lines.append("new file mode 100644\n")
            if name not in current:
                lines.append("deleted file mode 100644\n")
            for line in difflib.unified_diff(old, new, "a/" + name if name in original else "/dev/null",
                                             "b/" + name if name in current else "/dev/null", n=4):
                lines.append(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n")
        patches[patch] = "".join(lines).encode()
    return patches


def rebuild(original, series, export=None, patch_dir=SERIES):
    with tempfile.TemporaryDirectory(prefix="wry-source-") as temp:
        dest = Path(temp)
        write(dest, original)
        conflicts = []
        for patch, names in series.items():
            command = ["git", "-c", "core.autocrlf=false", "apply", "--whitespace=nowarn"]
            path = str(patch_dir / safe(patch))
            before = snapshot(dest)
            result = subprocess.run([*command, path], cwd=dest, capture_output=True, text=True)
            if result.returncode:
                reverse = subprocess.run([*command, "--reverse", "--check", path], cwd=dest, capture_output=True)
                conflicts.append(f"{patch} already present, review removal" if not reverse.returncode
                                 else f"{patch} needs a new patch\n{result.stderr.strip()}")
                continue
            if differences(before, snapshot(dest)) != sorted(names):
                raise ValueError(f"Patch changed unexpected paths: {patch}")
            print(f"Applied {patch}")
        if export:
            export.mkdir(parents=True, exist_ok=False)
            write(export, snapshot(dest))
        if conflicts:
            raise ValueError("\n".join(conflicts))
        return snapshot(dest)


def cargo_check(version):
    workspace = ROOT / "apps/tauri"
    lock = tomllib.loads((workspace / "Cargo.lock").read_text(encoding="utf-8"))
    packages = [pkg for pkg in lock["package"] if pkg["name"] == "wry"]
    unused = lock.get("patch", {}).get("unused", [])
    if len(packages) != 1 or packages[0]["version"] != version or "source" in packages[0] or any(p["name"] == "wry" for p in unused):
        raise ValueError("Cargo.lock must select the patched Wry exactly once")
    manifest = tomllib.loads((workspace / "Cargo.toml").read_text(encoding="utf-8"))
    desktop = tomllib.loads(DESKTOP.read_text(encoding="utf-8"))["dependencies"]["wry"]
    if ((workspace / manifest["patch"]["crates-io"]["wry"]["path"]).resolve() != TREE
            or desktop.get("version") != "=" + version or {"path", "git", "registry"}.intersection(desktop)):
        raise ValueError("Desktop and Tauri must use the same Wry source")


def latest():
    with urlopen("https://index.crates.io/3/w/wry", timeout=30) as response:
        releases = [json.loads(line) for line in response.read().splitlines() if line.strip()]
    return max((p for p in releases if not p["yanked"] and VERSION.fullmatch(p["vers"])),
               key=lambda p: tuple(map(int, p["vers"].split("."))))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["check", "record", "preview", "upgrade", "latest"])
    parser.add_argument("--version")
    parser.add_argument("--sha256")
    parser.add_argument("--crate", type=Path, help="Local copy of the exact published .crate archive")
    parser.add_argument("--export", type=Path, help="Preview in a new directory, including non-conflicting patches")
    parser.add_argument("--resolved", type=Path, help="Reviewed candidate tree from a previous preview")
    parser.add_argument("--assignments", type=Path, help="Candidate patch file map for reorganized upstream sources")
    parser.add_argument("--latest", action="store_true", help="Preview the latest stable crates.io release")
    args = parser.parse_args()
    pin = json.loads(PIN.read_bytes())
    if args.action == "latest":
        release = latest()
        print(f"Installed {pin['version']}\nLatest stable {release['vers']}\nSHA-256 {release['cksum']}")
        return
    updating = args.action in ("preview", "upgrade")
    if (args.export and args.action != "preview") or (args.resolved and args.action != "upgrade"):
        parser.error("--export is for preview and --resolved is for upgrade")
    if args.assignments and not args.resolved:
        parser.error("--assignments requires --resolved")
    if args.latest:
        if args.action != "preview" or args.version or args.sha256 or args.crate:
            parser.error("--latest is for online preview only")
        release = latest()
        args.version, args.sha256 = release["vers"], release["cksum"]
        print(f"Installed {pin['version']}\nLatest stable {args.version}\nSHA-256 {args.sha256}", flush=True)
    if updating != bool(args.version and args.sha256) or bool(args.version) != bool(args.sha256):
        parser.error("Supply --version and --sha256 together for preview and upgrade only")
    version = args.version or pin["version"]
    archive = fetch(version, args.sha256 or pin["sha256"], args.crate)
    base = upstream(version, archive)
    current = snapshot(TREE)
    series = pin["patches"]
    if args.action == "record":
        write(SERIES, record(base, current, series))
        return
    if set(series) != {p.name for p in SERIES.glob("*.patch")}:
        raise ValueError("Every patch must be listed in series.json")
    if args.resolved:
        result = snapshot(args.resolved)
        if any(not p.startswith("src/") for p in differences(base, result)):
            raise ValueError("A resolved candidate must retain the original licenses, manifest and build script")
    else:
        result = rebuild(base, series, args.export)
    delta = differences(current, result)
    if args.action == "check":
        cargo_check(version)
        if delta:
            raise ValueError(f"Vendored Wry diverges from the published crate and patches: {delta}")
        print(f"Wry {version} reproduced, {len(result)} files")
        return
    print(f"Wry {pin['version']} -> {version}. Changed files ({len(delta)})")
    for name in delta:
        print(name)
    if args.action == "preview":
        return
    # Ensure no local hot fix or unrecorded file can disappear during a refresh.
    cargo_check(pin["version"])
    desktop = DESKTOP.read_bytes()
    old_pin = f'wry = {{ version = "={pin["version"]}"'.encode()
    if desktop.count(old_pin) != 1:
        raise ValueError("Expected one desktop Wry dependency to update")
    old = upstream(pin["version"], fetch(pin["version"], pin["sha256"], None))
    if rebuild(old, series) != current:
        raise ValueError("Record local modifications before upgrading")
    if args.assignments:
        series = json.loads(args.assignments.read_bytes())
    elif args.resolved:
        changed = set(differences(base, result))
        series = {patch: [p for p in paths if p in changed] for patch, paths in series.items()}
        series = {patch: paths for patch, paths in series.items() if paths}
    patches = record(base, result, series)
    # Verify a regenerated series before any edit, including resolutions supplied
    # by a maintainer. A dropped or renamed path must be reproducible next time.
    with tempfile.TemporaryDirectory(prefix="wry-series-") as temp:
        write(Path(temp), patches)
        if rebuild(base, series, patch_dir=Path(temp)) != result:
            raise ValueError("Candidate patches did not reproduce the reviewed source")
    write(TREE, {name: result[name] for name in delta if name in result})
    for name in current.keys() - result.keys():
        (TREE / safe(name)).unlink()
    write(SERIES, patches)
    for patch in pin["patches"].keys() - series.keys():
        (SERIES / safe(patch)).unlink()
    pin["patches"] = series
    DESKTOP.write_bytes(desktop.replace(old_pin, f'wry = {{ version = "={version}"'.encode()))
    pin.update(version=version, sha256=args.sha256)
    PIN.write_bytes((json.dumps(pin, indent=2) + "\n").encode())
    print(f"Refresh Cargo.lock with cargo update --manifest-path apps/tauri/Cargo.toml -p wry --precise {version}")


if __name__ == "__main__":
    main()
