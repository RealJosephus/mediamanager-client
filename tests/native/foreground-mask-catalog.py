import hashlib
import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / "apps/tauri/playback/mask"))
from catalog import catalog

reference = root / "packages/plugins/mask-mediapipe-selfie"
with TemporaryDirectory() as work:
    plugins, output = Path(work) / "plugins", Path(work) / "VideoMasks"
    catalog(plugins, output)
    assert json.loads((output / "catalog.json").read_bytes()) == []

    installed = plugins / "another-directory"
    models = installed / "assets"
    models.mkdir(parents=True)
    meta = json.loads((reference / "model.json").read_bytes())
    model = models / "portrait weights.tflite"
    model.write_bytes((reference / meta["file"]).read_bytes())
    meta["file"] = "assets/portrait weights.tflite"
    (installed / "inventory.json").write_text(json.dumps(meta))
    (installed / "manifest.json").write_text(json.dumps({
        "id": "test-portrait", "slot": "video-mask", "entry": "provider.mjs",
        "assets": ["inventory.json", meta["file"], "unrelated.glsl"]
    }))
    (installed / "unrelated.glsl").write_text("Not a host program")
    (installed / "provider.mjs").write_text("throw Error('Packaging must never execute a provider')")
    catalog(plugins, output)
    entry, = json.loads((output / "catalog.json").read_bytes())
    assert (entry["plugin"], entry["asset"], entry["inventory"]) == ("test-portrait", meta["file"], "inventory.json")
    program, = output.glob("*.glsl")
    assert hashlib.sha256(program.read_bytes()).hexdigest() == entry["sha256"] == program.stem
    assert program.read_bytes() != (installed / "unrelated.glsl").read_bytes()

    model.write_bytes(b"bad weights")
    catalog(plugins, output)
    assert json.loads((output / "catalog.json").read_bytes()) == [] and not program.exists()
print("Verified optional mask discovery, repackaged model, digest check and stale program removal")
