"""Verify that release provenance is tied to a single linked host and its actual bytes."""
import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

TOOLS = Path(__file__).resolve().parents[2] / "tools/release"
sys.path.insert(0, str(TOOLS))
from cargo_layout import asset_directories, release_fingerprints
from desktop import verify_msys_source


class ReleaseInputs(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_release_build_units(self):
        cargo = {"target_directory": self.root / "target", "build_directory": self.root / "build cache"}
        crate = "mediamanager-mobile"
        for root, unit, fingerprint in (
            (cargo["target_directory"], f"build/{crate}-111", f".fingerprint/{crate}-111"),
            (cargo["build_directory"], f"build/{crate}/222", f"build/{crate}/222/fingerprint"),
        ):
            release = root / "aarch64-apple-ios/release"
            for other in (release / unit, root / "debug" / unit, release / "build/mediamanager-desktop/333"):
                (other / "out/tauri-codegen-assets").mkdir(parents=True)
            path = release / fingerprint / "lib-mediamanager_mobile.json"
            path.parent.mkdir(parents=True)
            path.write_text("{}")
            self.assertEqual(list(release_fingerprints(root)), [path])
        dirs = list(asset_directories(cargo, crate))
        self.assertEqual(len(dirs), 2)
        self.assertTrue(all("release" in p.parts and crate in str(p) for p in dirs))

    def test_embedded_assets(self):
        ui, first, second = [self.root / p for p in ("dist", "build 1", "build 2")]
        for folder in (ui, first, second):
            folder.mkdir()
        body = b"const linked = true;"
        encoded = subprocess.check_output(["node", "-e", "process.stdout.write(require('node:zlib')."
                                           "brotliCompressSync(require('node:fs').readFileSync(0)))"], input=body)
        (ui / "app.js").write_bytes(body)
        (ui / "LICENSE").write_bytes(b"License text")
        (first / "hash.js").write_bytes(encoded)
        (second / "hash").write_bytes(b"License text")
        host = b"/app.js\0/LICENSE\0License text" + encoded
        cmd = ["node", TOOLS / "embedded-ui.mjs", ui, first, second]
        # Never combine unrelated partial builds to make one inventory.
        self.assertNotEqual(subprocess.run(cmd, input=host, capture_output=True).returncode, 0)
        (second / "hash.js").write_bytes(encoded)
        result = json.loads(subprocess.check_output(cmd, input=host))
        self.assertEqual(result["app.js"]["encoding"], "br")
        self.assertEqual(result["app.js"]["offset"], host.index(encoded))
        self.assertEqual(result["app.js"]["decodedSha256"], hashlib.sha256(body).hexdigest())
        self.assertEqual(result["LICENSE"]["encoding"], "identity")
        for corrupt in (host[:-1], host.replace(b"/app.js", b"/old.js")):
            self.assertNotEqual(subprocess.run(cmd, input=corrupt, capture_output=True).returncode, 0)

    def test_signature_requires_a_trusted_key(self):
        source = self.root / "archive.src.tar.zst"
        valid = "[GNUPG:] VALIDSIG 123\n[GNUPG:] TRUST_FULLY 0 pgp"
        with patch("desktop.run", return_value=valid):
            verify_msys_source(self.root, source)
        for status in ("", valid.replace("FULLY", "UNDEFINED"), valid + "\n[GNUPG:] REVKEYSIG 123"):
            with patch("desktop.run", return_value=status), self.assertRaises(ValueError):
                verify_msys_source(self.root, source)


if __name__ == "__main__":
    unittest.main()
