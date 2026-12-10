"""Package native graphs for installed video-mask manifests. Unsupported models remain usable by other hosts."""
import hashlib
import json
import re
import sys
import struct
from pathlib import Path

from compile_model import compile_model
from tflite import require


def asset(root, name):
    require(isinstance(name, str) and not re.search(r"[\x00-\x1f\x7f?#\\]", name)
            and not re.match(r"[a-z][a-z0-9+.-]*:", name, re.I)
            and all(s and s == s.strip() and s not in (".", "..") for s in name.split("/")), "invalid asset name")
    path = (root / name).resolve(strict=True)
    require(path.is_relative_to(root.resolve()) and path.stat().st_size <= 16 * 1024 * 1024, "invalid asset")
    return path


def catalog(root, target):
    target.mkdir(parents=True, exist_ok=True)
    entries, graphs, notices, seen = [], set(), [], set()
    for path in sorted(root.glob("*/manifest.json")):
        manifest = json.loads(path.read_bytes())
        if manifest.get("slot") != "video-mask":
            continue
        plugin = manifest["id"]
        require(re.fullmatch("[a-z0-9][a-z0-9-]{1,62}[a-z0-9]", plugin) and plugin not in seen,
                "invalid or duplicate video-mask plugin ID")
        seen.add(plugin)
        assets = manifest.get("assets", [])
        for meta in (s for s in assets if s.endswith(".json")):
            try:
                inventory = json.loads(asset(path.parent, meta).read_bytes())
                model = inventory.get("file", "")
                if not model.endswith(".tflite") or model not in assets:
                    continue
                weights = asset(path.parent, model).read_bytes()
                require(len(weights) == inventory["bytes"] and hashlib.sha256(weights).hexdigest() == inventory["sha256"],
                        "model integrity check failed")
                program = compile_model(weights, inventory)
                data = program.encode("ascii")
                digest = hashlib.sha256(data).hexdigest()
                graph = target / (digest + ".glsl")
                graph.write_bytes(data)
                graphs.add(graph.name)
                _, h, w, _ = inventory["input"]["shape"]
                _, oh, ow, c = inventory["output"]["shape"]
                entries.append(dict(plugin=plugin, asset=model, inventory=meta, width=w, height=h,
                                    output_width=ow, output_height=oh, channels=c, sha256=digest))
            except (ValueError, KeyError, TypeError, IndexError, OSError, AttributeError, struct.error) as exc:
                print(f"Native mask model {plugin}/{meta} unavailable: {exc}", file=sys.stderr)
        if any(m["plugin"] == plugin for m in entries):
            for name in ("LICENSE", "NOTICE"):
                if (path.parent / name).is_file():
                    notices.append(f"{plugin}/{name}\n{asset(path.parent, name).read_text(encoding='utf-8')}")
    (target / "catalog.json").write_text(json.dumps(entries, indent=2) + "\n", encoding="utf-8")
    (target / "NOTICES.txt").write_text("\n".join(notices), encoding="utf-8")
    for old in target.glob("*.glsl"):
        if re.fullmatch(r"[a-f0-9]{64}\.glsl", old.name) and old.name not in graphs:
            old.unlink()


if __name__ == "__main__":
    catalog(Path(sys.argv[1]), Path(sys.argv[2]))
