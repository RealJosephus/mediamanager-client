"""Package the linked desktop host and resolve its actual dynamic imports."""
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

from sources import ROOT, LICENSE, archive_tree, digest, git, write_json


UPSTREAM_LICENSE = re.compile(r"^(?:licen[cs]es?|copying|unlicense)(?:$|[._ -])", re.I)
LICENSE_LIMIT = 4 * 1024 * 1024


def run(*cmd):
    return subprocess.check_output(cmd, text=True, encoding="utf-8").strip()


def download(url, dest):
    subprocess.run(["curl", "--fail", "--location", "--retry", "3", "--silent", "--show-error", url, "-o", dest], check=True)


def verify_msys_source(msys, source):
    # Use the trust database populated by MSYS2. Verification needs no keyring changes.
    result = run(msys / "usr/bin/bash.exe", "-lc",
                 'cd "$1" && /usr/bin/gpg --batch --homedir /etc/pacman.d/gnupg '
                 '--no-auto-key-retrieve --no-auto-check-trustdb --status-fd 1 --verify "$2.sig" "$2"',
                 "--", source.parent.as_posix(), source.name)
    tags = re.findall(r"^\[GNUPG:\] (\w+)", result, re.M)
    if tags.count("VALIDSIG") != 1 or not {"TRUST_FULLY", "TRUST_ULTIMATE"}.intersection(tags) or (
            {"REVKEYSIG", "EXPKEYSIG", "EXPSIG", "BADSIG", "ERRSIG"}.intersection(tags)):
        raise ValueError(f"Untrusted MSYS2 source signature for {source.name}: {tags}")
    source.with_suffix(source.suffix + ".verification").write_text(result + "\n", encoding="utf-8")


def upstream_licenses(sources, label, distribution):
    """Read top-level license files, never unpack paths or follow links from a source tarball."""
    refs = []
    with tarfile.open(fileobj=distribution, mode="r|*") as archive:
        for item in archive:
            parts = Path(item.name).parts
            if (not item.isfile() or not parts or ".." in parts or len(parts) > 2
                    or not UPSTREAM_LICENSE.match(parts[-1]) or item.size > LICENSE_LIMIT):
                continue
            body = archive.extractfile(item).read()
            if body.strip() and b"\0" not in body:
                refs.append(sources.license(label + "/" + item.name, body))
    return refs


def msys_git_licenses(sources, archive, name):
    """Some split packages ship a bare Git object store in the signed source archive."""
    refs = []
    for info in archive.getmembers():
        if not info.isfile() or not re.fullmatch(r"[\w.+-]+/\.SRCINFO", info.name):
            continue
        fields = archive.extractfile(info).read().decode("utf-8").splitlines()
        if not any(line.strip() == f"pkgname = {name}" for line in fields):
            continue
        for line in fields:
            pin = re.fullmatch(r"source = ([\w.+-]+)::git\+https://[^#\s]+#commit=([a-f0-9]{40})", line.strip())
            if not pin:
                continue
            project, commit = pin.groups()
            prefix = info.name.split("/")[0] + "/" + project + "/objects/"
            with tempfile.TemporaryDirectory() as temp:
                repo = Path(temp)
                git(repo, "init", "--bare", "--quiet")
                # Never import config, hooks, refs, alternates or links from the archive.
                for item in archive.getmembers():
                    if not item.isfile() or not item.name.startswith(prefix):
                        continue
                    relative = item.name[len(prefix):]
                    if not re.fullmatch(r"pack/pack-[a-f0-9]{40}\.(?:idx|pack)|[a-f0-9]{2}/[a-f0-9]{38}", relative):
                        continue
                    dest = repo / "objects" / relative
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    with dest.open("xb") as out:
                        shutil.copyfileobj(archive.extractfile(item), out)
                if git(repo, "rev-parse", commit + "^{commit}").decode().strip() != commit:
                    raise ValueError(f"Unexpected Git object for {name} at {commit}")
                for entry in git(repo, "ls-tree", "-z", "-l", commit).split(b"\0"):
                    meta, _, path = entry.partition(b"\t")
                    filename = path.decode("utf-8", errors="replace")
                    if not UPSTREAM_LICENSE.match(filename) or not meta.startswith(b"100"):
                        continue
                    _, kind, oid, size = meta.split()
                    if kind == b"blob" and int(size) <= LICENSE_LIMIT:
                        body = git(repo, "cat-file", "blob", oid.decode())
                        if body.strip() and b"\0" not in body:
                            refs.append(sources.license(f"{name}/{project}@{commit}/{filename}", body))
    return refs


def msys_source_licenses(sources, directory, name, row):
    # A legacy pacman license label (e.g. "LGPL") does not identify a specific SPDX text.
    source = directory / row["sourcePackage"]
    if source.parent != directory or digest(source) != row["sha256"]:
        raise ValueError(f"MSYS2 source archive changed for {name}")
    msys = Path(os.environ["UCRT_RUNTIME"]).parents[1]
    verify_msys_source(msys, source)
    refs = []
    with source.open("rb") as signed, tempfile.TemporaryFile() as uncompressed:
        subprocess.run([msys / "usr/bin/zstd.exe", "-dc"], stdin=signed, stdout=uncompressed, check=True)
        uncompressed.seek(0)
        with tarfile.open(fileobj=uncompressed, mode="r:") as outer:
            refs.extend(msys_git_licenses(sources, outer, name))
            for item in outer:
                if item.isfile() and re.search(r"\.(?:tar(?:\.(?:gz|bz2|xz))?|tgz|tbz2|txz)$", item.name, re.I):
                    refs.extend(upstream_licenses(sources, name + "/" + item.name, outer.extractfile(item)))
    return refs


def windows(executable, prefix, output, evidence):
    runtime = Path(os.environ["UCRT_RUNTIME"])
    system = Path(os.environ["SystemRoot"]) / "System32"
    objdump = runtime / "objdump.exe"
    msys = runtime.parents[1]
    pacman = msys / "usr/bin/pacman.exe"
    packages = {}
    imports = {}
    queue = [executable]
    seen = set()
    while queue:
        file = queue.pop()
        if file.name.lower() in seen:
            continue
        seen.add(file.name.lower())
        shutil.copy2(file, output / file.name)
        if file.parent == runtime:
            unix = "/ucrt64/bin/" + file.name
            pkg = run(pacman, "-Qoq", unix)
            if pkg not in packages:
                desc = next(p for p in (msys / "var/lib/pacman/local").glob(pkg + "-*/desc")
                            if f"%NAME%\n{pkg}\n" in p.read_text(encoding="utf-8"))
                fields = dict(re.findall(r"%(\w+)%\n(.*?)\n\n", desc.read_text(encoding="utf-8") + "\n", re.S))
                base = fields.get("BASE", pkg.replace("mingw-w64-ucrt-x86_64-", "mingw-w64-"))
                archive = f"{base}-{fields['VERSION'].split(':')[-1]}.src.tar.zst"
                url = "https://repo.msys2.org/mingw/sources/" + archive
                dest = evidence / archive
                if os.environ.get("MM_REBUILD_FROM"):
                    dest = Path(os.environ["MM_REBUILD_FROM"]) / "evidence/build/desktop" / archive
                elif not dest.exists():
                    download(url, dest)
                    download(url + ".sig", dest.with_suffix(".zst.sig"))
                    verify_msys_source(msys, dest)
                files = run(pacman, "-Qlq", pkg).splitlines()
                for path in files:
                    src = msys / path.lstrip("/")
                    if "/share/licenses/" in path and src.is_file():
                        local = evidence / "licenses" / pkg / path.split("/share/licenses/", 1)[1]
                        local.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copyfile(src, local)
                packages[pkg] = {"version": fields["VERSION"], "upstream": fields.get("URL"), "sourcePackage": archive,
                                 "url": url, "license": fields.get("LICENSE"), "sha256": digest(dest), "files": []}
            packages[pkg]["files"].append({"name": file.name, "sha256": digest(file)})
        imports[file.name] = re.findall(r"(?im)^\s*DLL Name: (.+?)\s*$", run(objdump, "-p", file))
        for lib in imports[file.name]:
            other = next((p / lib for p in (prefix / "bin", runtime, executable.parent) if (p / lib).is_file()), None)
            if other:
                queue.append(other)
            elif not (system / lib).exists() and not lib.lower().startswith(("api-ms-", "ext-ms-")):
                raise ValueError(f"{file.name} requires missing DLL {lib}")
    write_json(evidence / "msys2-packages.json", packages)
    write_json(evidence / "pe-imports.json", imports)
    (evidence / "pacman.lock").write_text(run(pacman, "-Q"), encoding="utf-8")


def macos(app, prefix, evidence):
    meta = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    executable = app / "Contents/MacOS" / meta["CFBundleExecutable"]
    frameworks = app / "Contents/Frameworks"
    frameworks.mkdir(exist_ok=True)
    brew = Path(run("brew", "--prefix"))
    cellar = Path(run("brew", "--cellar")).resolve()
    formulae = {f["name"]: f for f in json.loads(run("brew", "info", "--json=v2", "--installed"))["formulae"]}
    seen = {}
    packages = {}
    queue = [(executable, executable)]
    # libplacebo opens the Vulkan loader at runtime. MoltenVK supplies the ICD.
    for src in (brew / "opt/vulkan-loader/lib/libvulkan.1.dylib", brew / "opt/molten-vk/lib/libMoltenVK.dylib"):
        queue.append((src, frameworks / src.name))
    while queue:
        original, dest = queue.pop()
        if dest in seen:
            if original.resolve() != seen[dest]:
                raise ValueError(f"Conflicting dylibs for {dest}: {original}, {seen[dest]}")
            continue
        seen[dest] = original.resolve()
        if dest != executable:
            if original.resolve() != dest.resolve():
                shutil.copyfile(original, dest)
            dest.chmod(0o755)
            subprocess.run(["install_name_tool", "-id", "@rpath/" + dest.name, dest], check=True)
        if original.resolve().is_relative_to(cellar):
            name, version = original.resolve().relative_to(cellar).parts[:2]
            if name not in packages:
                keg = cellar / name / version
                recipe = keg / ".brew" / (name + ".rb")
                data = formulae[name]
                stable = data["urls"]["stable"]
                if not any(row["version"] == version for row in data["installed"]):
                    raise ValueError(f"Unrecognized installed Homebrew version: {keg}")
                expected = data["versions"]["stable"] + (f"_{data['revision']}" if data["revision"] else "")
                if expected != version:
                    raise ValueError(f"Homebrew stable source {expected} differs from linked {keg}")
                home = evidence / "homebrew" / name
                home.mkdir(parents=True)
                shutil.copyfile(recipe, home / recipe.name)
                shutil.copyfile(keg / "INSTALL_RECEIPT.json", home / "INSTALL_RECEIPT.json")
                if not os.environ.get("MM_REBUILD_FROM"):
                    # Homebrew verifies the recipe's source, patches and resources. Use the
                    # installed formula's version, including git-based formulae like x264.
                    with tempfile.TemporaryDirectory() as temp:
                        cache = Path(temp)
                        subprocess.run(["brew", "fetch", "--build-from-source", "--formula", name],
                                       env={**os.environ, "HOMEBREW_CACHE": temp}, check=True)
                        inputs = [p for p in cache.rglob("*") if p.relative_to(cache).parts[0] not in ("api", "locks")]
                        if not any(f.is_file() and not f.is_symlink() for f in inputs):
                            raise ValueError(f"Homebrew did not fetch corresponding source for {keg}")
                        archive_tree(cache, home / "formula-inputs.tar.gz", inputs)
                for p in keg.rglob("*"):
                    if p.is_file() and LICENSE.match(p.name):
                        dst = evidence / "licenses" / name / p.relative_to(keg)
                        dst.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copyfile(p, dst)
                packages[name] = {"version": version, "source": stable, "license": data.get("license"), "files": []}
            packages[name]["files"].append({"name": dest.name, "inputSha256": digest(original)})
        for row in run("otool", "-L", original).splitlines()[1:]:
            ref = row.strip().split(" (compatibility version")[0]
            if ref.startswith(("/usr/lib/", "/System/Library/")):
                continue
            if ref.startswith("@rpath/libswift") and (Path(run("xcrun", "--show-sdk-path")) / "usr/lib/swift" / (Path(ref).stem + ".tbd")).is_file():
                continue
            if ref.endswith("/" + original.name) and dest != executable:
                continue
            resolved = Path(ref.replace("@loader_path", str(original.parent)).replace("@executable_path", str(executable.parent)))
            if ref.startswith("@rpath/"):
                possible = [original.parent / ref[7:], prefix / "lib" / ref[7:], frameworks / ref[7:], brew / "lib" / ref[7:]]
                resolved = next((p for p in possible if p.is_file()), resolved)
            if not resolved.is_file():
                raise ValueError(f"Unresolved dylib {ref} in {original}")
            target = frameworks / resolved.name
            subprocess.run(["install_name_tool", "-change", ref, "@executable_path/../Frameworks/" + target.name, dest], check=True)
            queue.append((resolved, target))
    # MoltenVK's ICD must refer to the in-bundle library.
    icd = next((manifest for p in (brew / "opt/molten-vk/etc", brew / "etc", brew / "opt/molten-vk/share")
                if (manifest := p / "vulkan/icd.d/MoltenVK_icd.json").is_file()), None)
    if icd is None:
        raise FileNotFoundError("Cannot locate the installed MoltenVK ICD manifest")
    config = json.loads(icd.read_bytes())
    destination = app / "Contents/Resources/vulkan/icd.d" / icd.name
    driver = frameworks / "libMoltenVK.dylib"
    if Path(config["ICD"]["library_path"]).name != driver.name or not driver.is_file():
        raise ValueError(f"Unexpected Vulkan driver for {icd}")
    config["ICD"]["library_path"] = os.path.relpath(driver, destination.parent)
    write_json(destination, config)
    subprocess.run(["install_name_tool", "-rpath", str(prefix / "lib"), "@executable_path/../Frameworks", executable], check=True)
    for dylib in frameworks.glob("*.dylib"):
        subprocess.run(["codesign", "--force", "--sign", "-", dylib], check=True)
    subprocess.run(["codesign", "--force", "--sign", "-", app], check=True)
    subprocess.run(["codesign", "--verify", "--deep", "--strict", app], check=True)
    original = (prefix / "lib/libmpv.dylib").resolve(strict=True)
    packaged = [dest for dest, source in seen.items() if source == original]
    if len(packaged) != 1:
        raise ValueError(f"Expected one bundled copy of the playback build, found {packaged}")
    player = packaged[0]
    imports = run("otool", "-L", player)
    frameworks = ["AVFoundation", "CoreMedia", "CoreVideo"]
    if any(f"/{name}.framework/" not in imports for name in frameworks):
        raise ValueError(f"Missing sample-output frameworks in {player}: {imports}")
    code = player.read_bytes()
    options = ["gpu-next", "vo-avsamplebuffer", "avsamplebuffer-input"]
    if any(option.encode() + b"\0" not in code for option in options):
        raise ValueError(f"Missing Apple video output in {player}")
    write_json(evidence / "macos-video-outputs.json", {
        "inputSha256": digest(original), "packagedSha256": digest(player),
        "packagedAs": player.relative_to(app).as_posix(), "frameworks": frameworks, "options": options,
    })
    write_json(evidence / "homebrew-packages.json", packages)
    (evidence / "brew.lock").write_text(run("brew", "list", "--versions"), encoding="utf-8")


def linux_desktop_files(share):
    desktop = ROOT / "apps/tauri/desktop"
    app_id = "dev.mediamanager.client"
    applications = share / "applications"
    applications.mkdir(parents=True, exist_ok=True)
    shutil.copy2(desktop / f"{app_id}.desktop", applications)
    icons = share / "icons/hicolor"
    for image in sorted((desktop / "icons").glob("*x*.png")):
        target = icons / image.stem / "apps"
        target.mkdir(parents=True, exist_ok=True)
        shutil.copy2(image, target / f"{app_id}.png")
    scalable = icons / "scalable/apps"
    scalable.mkdir(parents=True, exist_ok=True)
    shutil.copy2(ROOT / "assets/brand/Icon.svg", scalable / f"{app_id}.svg")


def main():
    target, exe, prefix, out, evidence = sys.argv[1:]
    exe, prefix, out, evidence = (Path(arg).resolve() for arg in (exe, prefix, out, evidence))
    out.mkdir(parents=True)
    evidence.mkdir(parents=True)
    masks = ROOT / "apps/tauri/desktop/gen/VideoMasks"
    if target == "windows":
        windows(exe, prefix, out, evidence)
        shutil.copytree(masks, out / "VideoMasks")
    elif target == "macos":
        shutil.copytree(exe, out, symlinks=True, dirs_exist_ok=True)
        macos(out, prefix, evidence)
    elif target == "linux":
        linux_desktop_files(out / "usr/share")
        binary = out / "usr/bin" / exe.name
        binary.parent.mkdir(parents=True)
        shutil.copy2(exe, binary)
        libs = out / "usr/lib"
        shutil.copytree(masks, libs / "mediamanager-desktop/VideoMasks")
        # Tauri also uses the configured product name on Linux.
        (libs / "MediaManager").symlink_to("mediamanager-desktop", target_is_directory=True)
        for lib in sorted((prefix / "lib").glob("*.so*")):
            shutil.copy2(lib, libs / lib.name, follow_symlinks=False)
        launcher = out / "MediaManager"
        launcher.write_text('#!/bin/sh\nset -eu\nhere=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n'
                            'export XDG_DATA_DIRS="$here/usr/share:${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"\n'
                            'export LD_LIBRARY_PATH="$here/usr/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"\n'
                            'exec "$here/usr/bin/mediamanager-desktop" "$@"\n')
        launcher.chmod(0o755)
        deps = subprocess.check_output(["ldd", binary], env={**os.environ, "LD_LIBRARY_PATH": str(libs)}, text=True)
        if "not found" in deps:
            raise ValueError(deps)
        (evidence / "ldd.txt").write_text(deps)
        (evidence / "dpkg.lock").write_text(run("dpkg-query", "-W", "-f", r"${binary:Package} ${Version}\n"))
    else:
        raise ValueError(target)


if __name__ == "__main__":
    main()
