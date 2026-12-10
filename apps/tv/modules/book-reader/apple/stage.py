"""Stage the pinned, static libarchive (with LZMA) used by the tvOS pod."""
import hashlib
import json
import shutil
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

source = json.loads(Path(__file__).with_name("source.json").read_bytes())
release, digest = source["archive"], source["sha256"]
cache = Path(sys.argv[1]) / (digest + ".zip")
cache.parent.mkdir(parents=True, exist_ok=True)
if not cache.exists() or hashlib.sha256(cache.read_bytes()).hexdigest() != digest:
    with tempfile.NamedTemporaryFile(dir=cache.parent, delete=False) as target:
        partial = Path(target.name)
    try:
        with urllib.request.urlopen(release, timeout=90) as response, partial.open("wb") as target:
            shutil.copyfileobj(response, target)
        if hashlib.sha256(partial.read_bytes()).hexdigest() != digest:
            raise ValueError("Invalid libarchive XCFramework checksum")
        partial.replace(cache)
    finally:
        partial.unlink(missing_ok=True)
with zipfile.ZipFile(cache) as archive:
    archive.extractall(Path(__file__).parent / "vendor")
