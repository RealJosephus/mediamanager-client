"""Save offline registry inputs and the full notices supplied with those inputs."""
import hashlib
import json
import io
import os
import plistlib
import re
import shutil
import subprocess
import tarfile
import tempfile
import tomllib
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

from android_elf import inspect_elf
from restore import extract
from sources import ROOT, LICENSE, archive_tree, digest, git, record, write_json

SPDX = "d46e94e2c78ceede1cfc63cfa0396472d2798d4c"


def notices(sources, label, directory, candidates):
    refs = []
    for path in sorted(candidates):
        if path.is_file() and LICENSE.match(path.name):
            data = path.read_bytes()
            if b"\0" not in data:
                ref = sources.license(label + "/" + path.relative_to(directory).as_posix(), data)
                if ref:
                    refs.append(ref)
    return sorted(set(refs))


def spdx_texts(sources):
    repo = sources.checkout("https://github.com/spdx/license-list-data", SPDX)
    with tarfile.open(fileobj=io.BytesIO(git(repo, "archive", SPDX, "text"))) as tar:
        return {Path(m.name).stem: tar.extractfile(m).read() for m in tar if m.isfile() and m.name.endswith(".txt")}


def license_expression(sources, texts, key, expression):
    tokens = re.findall(r"[A-Za-z0-9][A-Za-z0-9.+-]*", str(expression))
    return [sources.license(key + " (" + t + ")", texts[t]) for t in tokens if t in texts]


def zip_notices(sources, key, archive):
    refs = []
    with zipfile.ZipFile(archive) as z:
        for item in z.infolist():
            if item.is_dir():
                continue
            name = Path(item.filename).name
            if LICENSE.match(name):
                body = z.read(item)
                if body.strip() and b"\0" not in body:
                    refs.append(sources.license(key + "/" + item.filename, body))
            elif name == "classes.jar" or item.filename.startswith("libs/") and name.endswith(".jar"):
                refs.extend(zip_notices(sources, key + "/" + item.filename, io.BytesIO(z.read(item))))
    return refs


def manifests_in(directory):
    return [*directory.glob("*/package.json"), *directory.glob("@*/*/package.json")]


def npm_packages(sources, texts, installed=None, *, pnpm=True):
    installed = installed or ROOT / "node_modules"
    if pnpm:
        manifests = [f for virtual in sorted((installed / ".pnpm").iterdir()) for f in manifests_in(virtual / "node_modules")]
    else:
        manifests = manifests_in(installed)
    packages = {}
    for manifest in manifests:
        directory = manifest.parent
        if directory.is_symlink() or directory.resolve() != directory.absolute():
            continue
        if not pnpm:
            manifests.extend(manifests_in(directory / "node_modules"))
        pkg = json.loads(manifest.read_bytes())
        key = pkg["name"] + "@" + pkg["version"]
        if key in packages:
            continue
        # Include notices in dist/ and bundled fonts/codecs as well as root licenses.
        candidates = []
        for parent, dirs, files in os.walk(directory):
            if "node_modules" in dirs:
                dirs.remove("node_modules")
            candidates.extend(Path(parent) / f for f in files if LICENSE.match(f))
        refs = notices(sources, key, directory, candidates)
        spdx = pkg.get("license", pkg.get("licenses"))
        refs.extend(license_expression(sources, texts, key, spdx))
        if not refs:
            raise ValueError(f"No license text for installed npm package {key}")
        packages[key] = {"license": spdx, "texts": sorted(set(refs)), "repository": pkg.get("repository"),
                         "author": pkg.get("author"), "packageJsonSha256": digest(manifest)}
    return packages


def npm(sources, store, texts):
    packages = npm_packages(sources, texts)
    indexes = [p for p in store.glob("*/index") if any(p.glob("*/*.json"))]
    if not packages or not indexes:
        raise ValueError(f"Missing installed workspace or populated pnpm content-addressed store: {store}")
    archive = sources.output / "source/pnpm-store.tar.gz"
    # projects/ holds links (junctions on Windows) back to live checkouts.
    # Offline installation needs only the integrity index and file content.
    members = []
    for index in indexes:
        content = index.with_name("files")
        if not content.is_dir():
            raise ValueError(f"Missing pnpm store content for {index}")
        for directory in (content, index):
            members.extend(directory.rglob("*"))
    archive_tree(store, archive, members)
    write_json(sources.output / "locks/installed-npm.json", packages)
    return packages


def verify_pnpm(sources):
    part = sources.components["client"]
    with tempfile.TemporaryDirectory(dir=sources.cache) as temp:
        root = Path(temp)
        mirror, checkout, store = root / "git", root / "client", root / "store"
        extract(sources.output / part["archive"]["file"], mirror)
        git(mirror, "fsck", "--connectivity-only")
        git(mirror, "clone", "-q", "-c", "core.autocrlf=false", "--no-hardlinks", str(mirror), str(checkout))
        if git(checkout, "rev-parse", "HEAD").decode().strip() != part["commit"]:
            raise ValueError("Offline workspace does not match the client source lock")
        extract(sources.output / "source/pnpm-store.tar.gz", store)
        tool = shutil.which("pnpm")
        env = {**os.environ, "CI": "1", "COREPACK_ENABLE_NETWORK": "0", "npm_config_offline": "true",
               "npm_config_store_dir": str(store), "npm_config_cache": str(root / "empty-npm-cache")}
        version = subprocess.check_output([tool, "--version"], env=env, cwd=checkout, text=True).strip()
        if "pnpm@" + version != json.loads((checkout / "package.json").read_bytes())["packageManager"]:
            raise ValueError(f"Different pnpm version during offline replay: {version}")
        report = sources.output / "evidence/offline/pnpm-install.log"
        report.parent.mkdir(parents=True, exist_ok=True)
        with report.open("wb") as stream:
            subprocess.run([tool, "install", "--offline", "--frozen-lockfile", "--store-dir", str(store)],
                           cwd=checkout, env=env, stdout=stream, stderr=subprocess.STDOUT, check=True)
        return record(report, sources.output)


def cargo(sources, manifests, texts):
    # Use cargo's own verification and directory-source layout for both the app and libdovi.
    vendor = sources.cache / "cargo-vendor"
    cmd = ["cargo", "vendor", "--locked", "--versioned-dirs", "--manifest-path", str(manifests[0])]
    for manifest in manifests[1:]:
        cmd += ["--sync", str(manifest)]
    cmd += [str(vendor)]
    config = subprocess.check_output(cmd, text=True)
    (sources.output / "locks/cargo-config.toml").write_text(re.sub(r'(?m)^directory = ".*"$', 'directory = "vendor/cargo"', config),
                                                            encoding="utf-8")
    packages = {}
    for manifest in sorted(vendor.glob("*/Cargo.toml")):
        pkg = tomllib.loads(manifest.read_text(encoding="utf-8"))["package"]
        key = pkg["name"] + "@" + pkg["version"]
        directory = manifest.parent
        refs = notices(sources, key, directory, directory.rglob("*"))
        if pkg.get("license-file"):
            path = directory / pkg["license-file"]
            if path.is_file():
                refs.append(sources.license(key, path.read_bytes()))
        refs.extend(license_expression(sources, texts, key, pkg.get("license")))
        if not refs:
            raise ValueError(f"No license text for vendored crate {key}")
        packages[key] = {"license": pkg.get("license"), "texts": sorted(set(refs)), "repository": pkg.get("repository"),
                         "packageChecksum": json.loads((directory / ".cargo-checksum.json").read_bytes())["package"]}
    archive_tree(vendor, sources.output / "source/cargo-vendor.tar.gz")
    write_json(sources.output / "locks/vendored-crates.json", packages)
    reports = []
    with tempfile.TemporaryDirectory(dir=sources.cache) as temp:
        root = Path(temp)
        extract(sources.output / "source/cargo-vendor.tar.gz", root / "vendor/cargo")
        config = root / ".cargo/config.toml"
        config.parent.mkdir()
        shutil.copyfile(sources.output / "locks/cargo-config.toml", config)
        for manifest in manifests:
            output = subprocess.check_output(["cargo", "metadata", "--locked", "--offline", "--format-version", "1",
                                              "--manifest-path", manifest], cwd=root,
                                             env={**os.environ, "CARGO_NET_OFFLINE": "true", "CARGO_HOME": str(root / "empty-cargo-home")})
            reports.append(sources.evidence("offline", "cargo-" + manifest.parent.name + ".json", output))
    return reports


def maven_source_notices(sources, coord, row, pom, pin, declared=()):
    """Bind the selected binary and its POM to a published Git source tree."""
    identity = ":".join((pom.findtext("{*}" + field) or "").strip()
                        for field in ("groupId", "artifactId", "version"))
    urls = {(entry.text or "").strip() for entry in pom.findall("{*}licenses/{*}license/{*}url")}
    binaries = {item["sha256"] for item in row["artifacts"] if item["name"].endswith((".aar", ".jar"))}
    if (identity != coord or binaries != {pin["artifacts"].get(coord)}
            or (pom.findtext("{*}scm/{*}url") or "").strip() != pin.get("scm", pin["repository"])
            or pin["licenseUrl"] not in urls):
        raise ValueError(f"Mismatched Maven source provenance for {coord}")
    name, commit = pin["name"], pin["commit"]
    repo = sources.checkout(pin["repository"], commit)
    if name not in sources.components:
        sources.add_git(name, pin["repository"], commit, repo=repo, recurse=False, recipes=pin["recipes"])
    component = sources.components[name]
    if component["commit"] != commit or component["repository"] != pin["repository"]:
        raise ValueError(f"Conflicting upstream source for {coord}")
    refs = []
    for path in pin["notices"]:
        data = git(repo, "show", commit + ":" + path)
        if not data.strip() or b"\0" in data:
            raise ValueError(f"Invalid upstream notice for {coord}: {path}")
        refs.append(sources.license(coord + "/" + path, data))
    component["licenses"] = sorted(set(component.get("licenses", [])).union(declared, refs))
    row["sourceComponent"] = name
    return refs


def maven_licenses(sources, home, coord, row, pom, texts):
    """Resolve the nearest explicit declaration from the POMs Gradle actually used."""
    cache = home / "caches/modules-2/files-2.1"
    seen = {coord}
    while True:
        declarations = pom.findall("{*}licenses/{*}license")
        if declarations:
            refs = []
            for entry in declarations:
                name, url = entry.findtext("{*}name") or "", entry.findtext("{*}url") or ""
                expression = "Apache-2.0" if "apache" in (name + url).lower() and "2" in name + url else name
                refs.extend(license_expression(sources, texts, coord, expression))
            return refs
        fields = ("groupId", "artifactId", "version")
        parts = [(pom.findtext("{*}parent/{*}" + field) or "").strip() for field in fields]
        if not all(re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.+-]*", part) for part in parts):
            return []
        parent = ":".join(parts)
        if parent in seen:
            raise ValueError(f"Cyclic Maven parent for {coord}: {parent}")
        seen.add(parent)
        group, artifact, version = parts
        directory = cache / group / artifact / version
        paths = sorted(directory.glob(f"*/{artifact}-{version}.pom"))
        if not paths:
            return []
        variants = {digest(path) for path in paths}
        if len(variants) != 1:
            raise ValueError(f"Ambiguous Maven parent for {coord}: {parent}")
        path = paths[0]
        data = path.read_bytes()
        pom = ET.fromstring(data)
        actual = [(pom.findtext("{*}" + field) or pom.findtext("{*}parent/{*}" + field) or "").strip()
                  for field in fields]
        if actual != parts:
            raise ValueError(f"Mismatched Maven parent for {coord}: {parent}")
        proof = sources.evidence("maven-parents", path.relative_to(cache), data)
        row.setdefault("licenseParents", []).append({"component": parent, **proof})


def gradle(sources, home, evidence, project, texts, payload):
    abi = payload.native["abi"]
    libraries = payload.native["libraries"]
    pins = json.loads((ROOT / "tools/release/components.json").read_bytes())
    source_pins = {coord: pin for pin in pins["maven-sources"] for coord in pin["artifacts"]}
    resolved = sorted((evidence / "maven").glob("*[Rr]eleaseRuntimeClasspath.json"))
    if not resolved:
        raise ValueError("Gradle did not record the app's resolved release classpath")
    for graph in resolved:
        dependencies = json.loads(graph.read_bytes())
        missing = []
        for coord, row in dependencies.items():
            refs = []
            for entry in row["artifacts"]:
                path = Path(entry.pop("path"))
                if digest(path) != entry["sha256"]:
                    raise ValueError(f"Changed resolved Gradle artifact: {coord}/{path.name}")
                if path.suffix in (".jar", ".aar"):
                    refs.extend(zip_notices(sources, coord, path))
                if path.suffix == ".aar":
                    with zipfile.ZipFile(path) as aar:
                        for item in aar.namelist():
                            if not item.startswith("jni/" + abi + "/") or not item.endswith(".so"):
                                continue
                            member = "lib/" + item.removeprefix("jni/")
                            if member not in libraries:
                                continue
                            data = aar.read(item)
                            try:
                                code = inspect_elf(data, abi, item)["executableLoadSha256"]
                            except ValueError:
                                continue  # Another provider can supply the selected compatible library.
                            if code == libraries[member]["executableLoadSha256"]:
                                libraries[member].setdefault("mavenInputs", []).append({
                                    "component": coord, "aar": entry["name"], "member": item,
                                    "sha256": hashlib.sha256(data).hexdigest(),
                                })
            for entry in row["sources"]:
                path = evidence / "maven" / entry["file"]
                if digest(path) != entry["sha256"]:
                    raise ValueError(f"Changed Maven source input: {path}")
                if path.suffix == ".jar":
                    refs.extend(zip_notices(sources, coord + "/sources", path))
                elif path.suffix == ".pom":
                    pom = ET.fromstring(path.read_bytes())
                    row["scm"] = pom.findtext("{*}scm/{*}url")
                    declared = maven_licenses(sources, home, coord, row, pom, texts)
                    refs.extend(declared)
                    if pin := source_pins.get(coord):
                        refs.extend(maven_source_notices(sources, coord, row, pom, pin, declared))
            # React Native and Hermes AARs contain native code whose corresponding sources are Git inputs.
            if coord.startswith(("io.github.react-native-tvos:", "com.facebook.react:", "com.facebook.hermes:")):
                component = "hermes" if ":hermes-" in coord else "react-native-tvos"
                if component in sources.components:
                    row["sourceComponent"] = component
                    refs.extend(sources.components[component]["licenses"])
            if coord.startswith("com.facebook.fresco:") and coord.endswith(":3.7.0"):
                row["sourceComponent"] = "fresco"
                fresco = sources.components["fresco"]
                refs.extend(fresco["licenses"])
                properties = (sources.output / "evidence/fresco/gradle.properties").read_text().splitlines()
                for name, pin in pins["fresco-codecs"].items():
                    if coord.split(":")[1] in pin["modules"]:
                        if pin["property"] not in properties:
                            raise ValueError(f"{name} differs from the Fresco build recipe")
                        if name not in sources.components:
                            url = pin["repository"]
                            sources.add_git(name, url if url.startswith("https://") else "https://github.com/" + url,
                                            pin["commit"], recurse=False)
                        row.setdefault("nativeDependencies", []).append(name)
                        refs.extend(sources.components[name]["licenses"])
            if any(a["name"].endswith((".aar", ".jar")) for a in row["artifacts"]):
                if not refs:
                    missing.append(f"No license text for resolved Android component {coord}")
                if "sourceComponent" not in row and not any(s["file"].endswith(".jar") for s in row["sources"]):
                    missing.append(f"No corresponding sources for resolved Android component {coord}")
            row["licenses"] = sorted(set(refs))
        if missing:
            raise ValueError("\n".join(missing))
        write_json(sources.output / "locks/maven" / graph.name, dependencies)
    # AGP keeps local JNI compilation outside the app's Cargo and codec build trees.
    for row in json.loads((evidence / "maven/projects.json").read_bytes()):
        project_dir = Path(row["directory"])
        for root in (project_dir / ".cxx", Path(row["build"]) / "intermediates/cxx"):
            for cache in sorted(root.glob("**/" + abi + "/CMakeCache.txt")):
                scope = "gradle-native/" + row["path"].replace(":", "/").strip("/") + "/" + cache.parent.relative_to(root).as_posix()
                for filename in ("CMakeCache.txt", "compile_commands.json", "build.ninja"):
                    f = cache.with_name(filename)
                    if f.is_file():
                        sources.evidence(scope, filename, f.read_bytes())
    for directory in ("caches/modules-2", "wrapper/dists"):
        root = home / directory
        if not root.is_dir():
            raise ValueError(f"Missing Gradle offline input: {root}")
        archive_tree(root, sources.output / ("source/gradle-" + root.name + ".tar.gz"),
                     [p for p in root.rglob("*") if p.suffix not in (".lock", ".lck") and p.name != "gc.properties"])
    sources.lock("gradle-wrapper.properties", project / "gradle/wrapper/gradle-wrapper.properties")
    write_json(sources.output / "locks/android-toolchain.json", {
        "java": subprocess.run(["java", "-version"], capture_output=True, text=True, check=True).stderr,
        "sdkPackages": {p.relative_to(Path(os.environ["ANDROID_HOME"])).as_posix(): p.read_text(encoding="utf-8")
                        for p in Path(os.environ["ANDROID_HOME"]).rglob("source.properties")},
    })


def pods(sources, project):
    root = project / "Pods"
    sources.lock("Podfile.lock", project / "Podfile.lock")
    sources.lock("Pods-Manifest.lock", root / "Manifest.lock")
    if (project / "Podfile.lock").read_bytes() != (root / "Manifest.lock").read_bytes():
        raise ValueError("Installed CocoaPods differ from the Podfile.lock")
    notices(sources, "CocoaPods", root, root.rglob("*"))
    for ack in (root / "Target Support Files").rglob("*-acknowledgements.plist"):
        for section in plistlib.loads(ack.read_bytes()).get("PreferenceSpecifiers", []):
            if section.get("FooterText"):
                sources.license("CocoaPods/" + section["Title"], section["FooterText"].encode("utf-8"))
    # Keep the generated Pods integration, XCFrameworks, workspace and relative header links
    # in their original positions. Offline xcodebuild can then use the resolved Pods directly.
    members = [p for p in project.rglob("*") if not set(p.relative_to(project).parts) & {"xcuserdata", ".git"}
               and p.name != ".xcode.env.local"]
    archive_tree(ROOT, sources.output / "source/apple-tv-project.tar.gz", members)
    write_json(sources.output / "locks/cocoapods-environment.json", {
        "workspaceRoot": str(ROOT), "pod": subprocess.check_output(["pod", "--version"], text=True).strip(),
        "xcode": subprocess.check_output(["xcodebuild", "-version"], text=True).strip()})
