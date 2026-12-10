"""Stage the pinned, static libarchive (with LZMA) used by the tvOS pod."""
import hashlib
import shutil
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

release = "https://github.com/Lakr233/libarchive.xcframework/releases/download/upstream.03036ffa409a.1/libarchive.xcframework.zip"
digest = "9b2fce99617c7b4cd6f1fdb344a56668296edec6102ce18ebac69ff737bf3bb1"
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
