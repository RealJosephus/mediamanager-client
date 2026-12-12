"""Locate the release build units in both Cargo artifact layouts."""
from pathlib import Path


def release_fingerprints(root):
    for pattern in ("**/release/.fingerprint/*/*.json", "**/release/build/*/*/fingerprint/*.json"):
        yield from root.glob(pattern)


def asset_directories(metadata, crate):
    roots = {Path(metadata[key]).resolve() for key in ("build_directory", "target_directory") if metadata.get(key)}
    for root in sorted(roots):
        for unit in (f"{crate}-*", f"{crate}/*"):
            for path in sorted(root.glob(f"**/release/build/{unit}/out/tauri-codegen-assets")):
                if path.is_dir():
                    yield path
