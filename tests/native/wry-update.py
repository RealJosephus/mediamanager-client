"""Exercise the actual upgrade command against a scratch checkout and the locked release."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools/vendor"))
import wry


def exercise(root):
    for directory in ("vendor/wry", "vendor/wry-patches"):
        shutil.copytree(ROOT / directory, root / directory)
    for name in ("tools/vendor/wry.py", "apps/tauri/Cargo.toml", "apps/tauri/Cargo.lock", "apps/tauri/desktop/Cargo.toml"):
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / name, path)
    pin = json.loads(wry.PIN.read_bytes())
    version, checksum = pin["version"], pin["sha256"]
    args = ["--version", version, "--sha256", checksum]
    # Seed the scratch Cargo cache so every subsequent fetch uses the same bytes.
    cache = root / ".cargo"
    archive = cache / "registry/cache/index.crates.io-replay" / f"wry-{version}.crate"
    archive.parent.mkdir(parents=True)
    archive.write_bytes(wry.fetch(version, checksum, None))

    def run(*command, fail=None):
        completed = subprocess.run([sys.executable, "-B", "tools/vendor/wry.py", *command],
                                   env=dict(os.environ, CARGO_HOME=str(cache)), cwd=root,
                                   text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        if fail is None and completed.returncode or fail and (not completed.returncode or fail not in completed.stdout):
            raise AssertionError(completed.stdout)

    def state():
        return {p: hashlib.sha256(p.read_bytes()).digest() for folder in ("vendor", "apps")
                for p in (root / folder).rglob("*") if p.is_file()}

    before = state()
    candidate = root / "candidate"
    run("preview", *args, "--export", candidate)
    run("upgrade", "--latest", fail="online preview only")
    run("upgrade", "--version", version, "--sha256", "0" * 64, fail="checksum mismatch")
    assert state() == before
    run("upgrade", *args)
    run("check")
    assert state() == before, "Reinstalling the pinned version changed the checkout"

    local = root / "vendor/wry/src/lib.rs"
    original = local.read_bytes()
    local.write_bytes(original + b"\n// local edit\n")
    modified = state()
    run("upgrade", *args, fail="Record local modifications")
    assert state() == modified
    local.write_bytes(original)

    new_path = "src/replay_test.rs"
    (candidate / new_path).write_bytes(b"// reviewed new path without trailing newline")
    run("upgrade", *args, "--resolved", candidate, fail="Assign each modified file")
    assert state() == before
    assignments = root / "patches.json"
    assignments.write_text(json.dumps({**pin["patches"], "99-moved-source.patch": [new_path]}), encoding="utf-8")
    run("upgrade", *args, "--resolved", candidate, "--assignments", assignments)
    run("check")
    assert (root / "vendor/wry" / new_path).read_bytes() == (candidate / new_path).read_bytes()

    # Retire an integrated change and ensure no extra path or patch survives.
    (candidate / new_path).unlink()
    run("upgrade", *args, "--resolved", candidate)
    run("check")
    assert state() == before
    print(f"Wry {version} preview, clean upgrade, rejected edits, reassignment and patch retirement passed")


with tempfile.TemporaryDirectory(prefix="wry-update-") as directory:
    exercise(Path(directory))
