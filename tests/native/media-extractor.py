"""Exercise the desktop metadata service and real CLI against a loopback audio source."""
import functools
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import threading
import wave


with tempfile.TemporaryDirectory() as work, tempfile.TemporaryDirectory(dir="packages/plugins") as package:
    plugin = Path(package)
    (plugin / "manifest.json").write_text(json.dumps({
        "id": "fixture-resolver", "name": "Fixture", "version": "1.0.0", "slot": "source", "entry": "provider.mjs",
        "sourceCapabilities": ["streamExtractor", "playback"], "requiredHostCapabilities": ["sidecarProcess"],
    }), encoding="utf-8")
    (plugin / "provider.mjs").write_text(
        "export async function connectSource({ url }, { extractMedia }) {\n"
        "  const media = await extractMedia(url);\n"
        "  return { serverId: media.id, serverName: media.title, playable: true, async signOut() {} };\n"
        "}\n", encoding="utf-8")
    with wave.open(str(Path(work) / "tone.wav"), "wb") as file:
        file.setparams((1, 2, 16000, 0, "NONE", ""))
        file.writeframes(b"".join(struct.pack("<h", int(math.sin(i * math.tau * 440 / 16000) * 8192))
                                  for i in range(16000)))
    handler = functools.partial(SimpleHTTPRequestHandler, directory=work)
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        reader = threading.Thread(target=server.serve_forever)
        reader.start()
        try:
            executable = str(Path(sys.argv[1]).resolve(strict=True))
            subprocess.run(["cargo", "test", "--locked", "--manifest-path", "apps/tauri/Cargo.toml",
                            "-p", "mediamanager-plugin-policy", "--features", "extractor-integration",
                            "real_media_extractor_reports_local_formats_without_downloading"], check=True, env={
                **os.environ,
                "MM_TEST_MEDIA_URL": f"http://127.0.0.1:{server.server_port}/tone.wav?track=1&take=2",
                "MM_MEDIA_EXTRACTORS": json.dumps({"fixture-resolver": executable, "other": executable}),
            })
        finally:
            server.shutdown()
            reader.join()
