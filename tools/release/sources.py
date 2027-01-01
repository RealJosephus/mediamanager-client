"""Archive the exact Git inputs (including gitlinks), build overlays and original license texts."""
import gzip
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import tarfile
import tempfile
import time
from pathlib import Path
from urllib.parse import urljoin

ROOT = Path(__file__).resolve().parents[2]
LICENSE = re.compile(r"^(?:licen[cs]es?|copying|copyright|notice|patents|ofl|ftl|unlicense|authors|acknowledg[e]?ments)(?:$|[._ -])", re.I)


def git(repo, *args, stderr=None):
    return subprocess.check_output(["git", "-C", repo, *args], stderr=stderr)


def fetch_revision(repo, url, commit):
    for delay in (2, 4, None):
        try:
            git(repo, "fetch", "--quiet", "--depth=1", "--no-tags", url, commit, stderr=subprocess.PIPE)
            return
        except subprocess.CalledProcessError as error:
            print(error.stderr.decode("utf-8", errors="replace"), flush=True)
            if delay is None or not re.search(rb"returned error: (?:502|503|504)\b", error.stderr):
                raise
            time.sleep(delay)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def record(path, root):
    return {"file": path.relative_to(root).as_posix(), "bytes": path.stat().st_size, "sha256": digest(path)}


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8", newline="\n")


def archive_tree(source, archive, members=None):
    """Stable order, permissions, timestamps and gzip header. Preserve relative symlinks."""
    archive.parent.mkdir(parents=True, exist_ok=True)
    files = sorted(source.rglob("*") if members is None else members, key=lambda p: p.relative_to(source).as_posix())
    with archive.open("xb") as output, gzip.GzipFile(filename="", fileobj=output, mode="wb", mtime=0, compresslevel=3) as gz:
        with tarfile.open(fileobj=gz, mode="w|", format=tarfile.PAX_FORMAT) as tar:
            for path in files:
                rel = path.relative_to(source).as_posix()
                info = tar.gettarinfo(str(path), arcname=rel)
                if info.issym() and os.path.isabs(info.linkname):
                    target = path.resolve(strict=True)
                    if not target.is_relative_to(source):
                        raise ValueError(f"Absolute link outside archive: {path} -> {target}")
                    info.linkname = os.path.relpath(target, path.parent).replace(os.sep, "/")
                info.uid = info.gid = info.mtime = 0
                info.uname = info.gname = ""
                if info.isfile():
                    info.mode = 0o755 if path.stat().st_mode & stat.S_IXUSR else 0o644
                    with path.open("rb") as stream:
                        tar.addfile(info, stream)
                elif info.isdir() or info.issym() or info.islnk():
                    if info.isdir():
                        info.mode = 0o755
                    tar.addfile(info)
                else:
                    raise ValueError(f"Unsupported release input: {path}")


class Sources:
    def __init__(self, output, cache):
        self.output = output
        self.cache = cache
        self.components = {}
        self.texts = {}
        self.archives = {}

    def license(self, name, data):
        if not data.strip():
            return None
        sha = hashlib.sha256(data).hexdigest()
        if sha not in self.texts:
            dest = self.output / "licenses" / (sha + ".txt")
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)
            self.texts[sha] = {**record(dest, self.output), "attributions": []}
        if name not in self.texts[sha]["attributions"]:
            self.texts[sha]["attributions"].append(name)
        return self.texts[sha]["file"]

    def checkout(self, url, commit):
        if not re.fullmatch(r"[a-f0-9]{40}", commit) or not url.startswith("https://"):
            raise ValueError(f"Expected immutable HTTPS source: {url} {commit}")
        repo = self.cache / hashlib.sha256(url.encode()).hexdigest()[:16]
        if not repo.exists():
            repo.mkdir(parents=True)
            git(repo, "init", "--bare", "-q")
        if subprocess.run(["git", "-C", repo, "cat-file", "-e", commit + "^{commit}"], stderr=subprocess.DEVNULL).returncode:
            fetch_revision(repo, url, commit)
        if git(repo, "rev-parse", commit + "^{commit}").decode().strip() != commit:
            raise ValueError(f"Expected a commit object for {url}")
        return repo

    def add_git(self, name, url, commit, *, repo=None, worktree=False, recipes=(), recurse=True):
        if name in self.components:
            raise ValueError(f"Duplicate source component: {name}")
        repo = repo or self.checkout(url, commit)
        if git(repo, "rev-parse", (("HEAD" if worktree else commit) + "^{commit}")).decode().strip() != commit:
            raise ValueError(f"Wrong revision for {name}")
        slug = name.replace("/", "--")
        dest = self.output / "source" / f"{slug}-{commit}.git.tar.gz"
        dest.parent.mkdir(parents=True, exist_ok=True)
        key = (url, commit)
        if key in self.archives:
            component = {**self.archives[key]}
        else:
            tree = git(repo, "ls-tree", "-r", "-t", "-z", commit).split(b"\0")
            objects = {commit.encode(), git(repo, "rev-parse", commit + "^{tree}").strip()}
            licenses = []
            for entry in filter(None, tree):
                header, filename = entry.split(b"\t", 1)
                mode, kind, oid = header.split()
                if kind == b"commit":
                    continue
                objects.add(oid)
                file = Path(os.fsdecode(filename))
                if kind == b"blob" and mode != b"120000" and (LICENSE.match(file.name) or "licenses" in file.parts or file.name == "README.ijg"):
                    if file.suffix.lower() in {"", ".txt", ".md", ".rst", ".lic", ".in", ".ofl", ".ijg"} or file.name.startswith("COPYING."):
                        body = git(repo, "cat-file", "blob", oid.decode())
                        if b"\0" not in body:
                            ref = self.license(name + "/" + file.as_posix(), body)
                            if ref:
                                licenses.append(ref)
            # Include the original commit object and every tree/blob. git archive alone
            # drops gitlinks, export-ignored files and the HEAD needed by the build scripts.
            with tempfile.TemporaryDirectory(dir=self.cache) as tmp:
                bare = Path(tmp)
                git(bare, "init", "--bare", "--template=", "-q")
                # pack-objects stages named packs in the input repository. Stream
                # into the destination indexer so the release may live on another volume.
                with tempfile.TemporaryFile(dir=self.cache) as ids:
                    ids.write(b"\n".join(sorted(objects)) + b"\n")
                    ids.seek(0)
                    with subprocess.Popen(["git", "-C", repo, "pack-objects", "--stdout", "--threads=1",
                                           "--no-reuse-delta", "--no-reuse-object"], stdin=ids, stdout=subprocess.PIPE) as pack:
                        try:
                            subprocess.run(["git", "-C", bare, "index-pack", "--stdin"], stdin=pack.stdout,
                                           stdout=subprocess.DEVNULL, check=True)
                        finally:
                            pack.stdout.close()
                        if pack.wait():
                            raise ValueError(f"Cannot pack Git source objects for {name}")
                (bare / "HEAD").write_bytes(b"ref: refs/heads/source\n")
                (bare / "refs/heads/source").write_bytes(commit.encode() + b"\n")
                (bare / "shallow").write_bytes(commit.encode() + b"\n")
                archive_tree(bare, dest)
            component = {"repository": url, "commit": commit, "archive": record(dest, self.output),
                         "format": "shallow-bare-git", "licenses": sorted(set(licenses))}
            self.archives[key] = component.copy()
        self.components[name] = component
        if recipes:
            component["buildRecipes"] = [self.evidence(name, file, git(repo, "show", commit + ":" + file)) for file in recipes]
        if worktree:
            patch = git(repo, "diff", "--binary", "--no-ext-diff", "--ignore-submodules=dirty", "HEAD")
            untracked = git(repo, "ls-files", "-z", "--others", "--exclude-standard").decode().split("\0")
            # Some codecs create object files in-tree. Only source additions and headers are build overlays.
            added = [repo / f for f in untracked if f and Path(f).suffix.lower() in {".c", ".cpp", ".h", ".m", ".mm", ".s", ".inc"} and (repo / f).is_file()]
            component["patches"] = [self.evidence(name, "working-tree.patch", patch)] if patch else []
            if added:
                overlay = dest.with_name(slug + "-added-source.tar.gz")
                archive_tree(repo, overlay, added)
                component["addedSource"] = record(overlay, self.output)
        if recurse:
            modules = subprocess.run(["git", "-C", repo, "config", "--blob", commit + ":.gitmodules",
                                      "--get-regexp", r"^submodule\..*\.path$"], capture_output=True)
            for line in modules.stdout.decode().splitlines():
                setting, path = line.split(None, 1)
                entry = git(repo, "ls-tree", commit, "--", path).decode().split()
                if not entry or entry[0] != "160000":
                    continue
                # A non-initialized optional submodule is outside a native build.
                local = repo / path
                initialized = (local / ".git").exists()
                if worktree and not initialized:
                    continue
                remote = git(repo, "config", "--blob", commit + ":.gitmodules", setting[:-4] + "url").decode().strip()
                remote = urljoin(url.rstrip("/") + "/", remote)
                # Same upstream object, including when freedesktop.org rate-limits CI.
                if remote == "https://gitlab.freedesktop.org/freetype/freetype.git":
                    remote = "https://github.com/freetype/freetype.git"
                child = name + "/" + path
                component.setdefault("submodules", {})[path] = child
                self.add_git(child, remote, entry[2], repo=local if initialized else None, worktree=worktree and initialized)
        return component

    def evidence(self, name, path, data):
        dest = self.output / "evidence" / name / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
        return record(dest, self.output)

    def lock(self, name, source):
        dest = self.output / "locks" / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, dest)
        return record(dest, self.output)

    def notices(self):
        dest = self.output / "THIRD-PARTY-NOTICES.txt"
        with dest.open("wb") as stream:
            stream.write(b"MediaManager client\n\n")
            for name, component in sorted(self.components.items()):
                stream.write(f"{name}  {component['repository']}  {component['commit']}\n".encode())
            for item in sorted(self.texts.values(), key=lambda i: min(i["attributions"])):
                labels = "\n".join(sorted(item["attributions"]))
                stream.write(f"\n\n{labels}\n\n".encode("utf-8"))
                stream.write((self.output / item["file"]).read_bytes())
            stream.write(b"\n")
