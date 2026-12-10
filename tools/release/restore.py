"""Verify the downloaded release and expand its immutable build inputs with Python 3.12+ and Git."""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import tarfile
import zipfile
from pathlib import Path, PurePosixPath


def sha(stream):
    return hashlib.file_digest(stream, "sha256").hexdigest()


def verify(bundle):
    manifest = json.loads((bundle / "build-manifest.json").read_bytes())
    # The bundle directory is dedicated to this release. Reject accidental mixing between ABIs.
    expected = {p["file"]: p for p in manifest["files"]}
    actual = {f.relative_to(bundle).as_posix() for f in bundle.rglob("*") if f.is_file()}
    if actual != expected.keys() | {"build-manifest.json"} or len(expected) != len(manifest["files"]):
        raise ValueError(f"Different release inventory: {actual ^ (expected.keys() | {'build-manifest.json'})}")
    for name in sorted(expected):
        path = bundle / name
        with path.open("rb") as stream:
            if path.stat().st_size != expected[name]["bytes"] or sha(stream) != expected[name]["sha256"]:
                raise ValueError(f"Release checksum mismatch: {name}")
    required = {"LICENSE", "THIRD-PARTY-NOTICES.txt", "locks/sources.json", "locks/licenses.json",
                "locks/pnpm-lock.yaml", "source/pnpm-store.tar.gz", "source/cargo-vendor.tar.gz"}
    if required - expected.keys():
        raise ValueError(f"Missing release sidecars: {sorted(required - expected.keys())}")
    if manifest["sources"] != json.loads((bundle / "locks/sources.json").read_bytes()):
        raise ValueError("Source lock disagrees with build manifest")
    for item in [manifest["product"], *(v["archive"] for v in manifest["sources"].values())]:
        if item != expected.get(item["file"]):
            raise ValueError(f"Inconsistent artifact record for {item['file']}")
    product = bundle / manifest["product"]["file"]
    members = {}
    if product.suffix == ".apk":
        with zipfile.ZipFile(product) as f:
            for entry in f.infolist():
                if not entry.is_dir():
                    if entry.filename in members:
                        raise ValueError(f"Duplicate APK member: {entry.filename}")
                    with f.open(entry) as stream:
                        members[entry.filename] = {"sha256": sha(stream), "bytes": entry.file_size}
    else:
        with tarfile.open(product, "r:gz") as f:
            for entry in f:
                parts = PurePosixPath(entry.name).parts
                if len(parts) < 2 or entry.isdir():
                    continue
                name = "/".join(parts[1:])
                if name in members:
                    raise ValueError(f"Duplicate tar member: {name}")
                if entry.issym():
                    members[name] = {"symlink": entry.linkname}
                else:
                    with f.extractfile(entry) as stream:
                        digest = sha(stream)
                        members[name] = {"sha256": digest, "bytes": stream.tell()}
    if members != manifest["members"]:
        raise ValueError("Final product member hashes differ from the build manifest")
    return manifest


def extract(archive, dest):
    dest.mkdir(parents=True, exist_ok=True)
    with tarfile.open(archive, "r:gz") as tar:
        tar.extractall(dest, filter="data")


def restore(bundle, manifest, dest):
    dest.mkdir(parents=True, exist_ok=False)
    client = dest / "client"
    components = manifest["sources"]
    urls = {}
    for name, part in components.items():
        archive = bundle / part["archive"]["file"]
        if part.get("format") != "shallow-bare-git":
            extract(archive, dest / "sources" / name)
            continue
        mirror = dest / "git" / archive.name.removesuffix(".git.tar.gz")
        if not mirror.exists():
            extract(archive, mirror)
            subprocess.run(["git", "-C", mirror, "fsck", "--connectivity-only"], check=True)
        if subprocess.check_output(["git", "-C", mirror, "rev-parse", "HEAD"], text=True).strip() != part["commit"]:
            raise ValueError(f"Source archive revision mismatch: {name}")
        urls[name] = mirror
        if name == "client":
            subprocess.run(["git", "clone", "-c", "core.autocrlf=false", "--no-hardlinks", mirror, client], check=True)
    target = manifest["target"]
    android = target in ("android", "android-quest", "android-tv")
    apple = target in ("ios", "apple-tv")
    build = client / ".test-input" / ("android" if android else "ios-player" if apple else "native")
    # Place sources in the same trees consumed by the ordinary build scripts.
    if target != "web":
        pins = json.loads((bundle / "locks/native-sources.json").read_bytes())
        def place(name, path):
            part = components[name]
            path.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run(["git", "clone", "-c", "core.autocrlf=false", "--no-hardlinks", urls[name], path], check=True)
            for subpath, child in part.get("submodules", {}).items():
                place(child, path / subpath)
        for name in pins:
            if name != "moltenvk":
                place(name, build / name)
    # Map source fetches for offline shell entry points without modifying the user's global Git config.
    gitconfig = dest / "offline.gitconfig"
    subprocess.run(["git", "config", "--file", gitconfig, "core.autocrlf", "false"], check=True)
    for name, mirror in urls.items():
        url = components[name]["repository"].removesuffix(".git")
        # A given build can use multiple revisions of one repo. The exact revisions are cloned
        # above; only the Web build fetches its own set into fresh codec directories.
        if target == "web" and name not in ("libmedia", "ffmpeg-wasm", "dav1d", "libvpx", "speex", "zlib"):
            continue
        for spelling in (url + ".git", url):
            subprocess.run(["git", "config", "--file", gitconfig, "--add", "url." + mirror.as_uri() + ".insteadOf", spelling], check=True)
    extract(bundle / "source/pnpm-store.tar.gz", dest / "pnpm-store")
    extract(bundle / "source/cargo-vendor.tar.gz", client / "vendor/cargo")
    config = client / ".cargo/config.toml"
    config.parent.mkdir(exist_ok=True)
    config.write_bytes((bundle / "locks/cargo-config.toml").read_bytes())
    if target == "web":
        extract(bundle / "source/engine-npm-cache.tar.gz", dest / "npm-cache/_cacache")
    else:
        if android:
            extract(bundle / "source/gradle-modules-2.tar.gz", dest / "gradle/caches/modules-2")
            extract(bundle / "source/gradle-dists.tar.gz", dest / "gradle/wrapper/dists")
            init = dest / "gradle/init.d"
            init.mkdir()
            shutil.copyfile(client / "tools/release/android-dependencies.gradle", init / "release.gradle")
            (init / "offline.gradle").write_text("gradle.startParameter.offline = true\n", encoding="utf-8")
        for file in (bundle / "source/downloads").glob("*"):
            if file.suffix == ".aar":
                folder = client / ".test-input/quest"
            elif file.name.startswith("ncnn-"):
                folder = client / ".test-input/depth-android"
            elif file.suffix == ".zip" and target == "apple-tv":
                folder = client / ".test-input/tv-book-archive"
            else:
                folder = build
            folder.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(file, folder / file.name)
        patch = bundle / "evidence/native/mpv/mpvkit-moltenvk.patch"
        if patch.exists():
            shutil.copyfile(patch, build / patch.name)
        if target.endswith("-tv"):
            template = next((bundle / "source").glob("expo-template-*.tgz"))
            folder = client / ".test-input/tv-template"
            folder.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(template, folder / template.name)
        if target == "apple-tv":
            project = client / "apps/tv/ios"
            extract(bundle / "source/apple-tv-project.tar.gz", client)
            original = json.loads((bundle / "locks/cocoapods-environment.json").read_bytes())["workspaceRoot"].encode()
            for file in project.rglob("*"):
                if not file.is_symlink() and file.is_file() and file.suffix in (".pbxproj", ".xcconfig", ".sh", ".xcfilelist", ".json"):
                    data = file.read_bytes()
                    if original in data:
                        file.write_bytes(data.replace(original, os.fsencode(client)))
    (dest / "bundle-path").write_text(str(bundle), encoding="utf-8")
    print(f"Restored {manifest['clientRevision']} into {client}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify", action="store_true")
    parser.add_argument("--to", type=Path)
    args = parser.parse_args()
    root = Path(__file__).resolve().parent
    release = verify(root)
    if args.to:
        restore(root, release, args.to.resolve())
    print(f"Verified {release['target']} {release['variant']}: {len(release['members'])} packaged members")
