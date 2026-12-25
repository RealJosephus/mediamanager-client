"""Exercise a third-party extension and an installed video provider with the desktop CLI."""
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
    provider = Path("packages/plugins/source-yt-dlp/manifest.json")
    provider_id = json.loads(provider.read_text(encoding="utf-8"))["id"]
    for width, height in ((320, 180), (640, 360)):
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"testsrc2=size={width}x{height}:rate=12",
                        "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", "1",
                        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-c:a", "aac",
                        str(Path(work) / f"{height}.mp4")], check=True)
    (Path(work) / "screen.html").write_text("""<!doctype html>
    <html><head><title>Seaside cinema</title></head><body>
    <video controls>
      <source src="180.mp4" type="video/mp4" width="320" height="180" label="Low">
      <source src="360.mp4" type="video/mp4" width="640" height="360" label="High">
      <track src="words.vtt" kind="subtitles" srclang="en" label="English">
    </video></body></html>""", encoding="utf-8")
    (Path(work) / "words.vtt").write_text("WEBVTT\n\n00:00:00.000 --> 00:00:00.800\nThe tide\n", encoding="utf-8")
    handler = functools.partial(SimpleHTTPRequestHandler, directory=work)
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        reader = threading.Thread(target=server.serve_forever)
        reader.start()
        try:
            executable = str(Path(sys.argv[1]).resolve(strict=True))
            page = f"http://127.0.0.1:{server.server_port}/screen.html"
            output = str(plugin / "video.json")
            subprocess.run(["cargo", "test", "--locked", "--manifest-path", "apps/tauri/Cargo.toml",
                            "-p", "mediamanager-plugin-policy", "--features", "extractor-integration",
                            "real_media_extractor_reports_local_formats_without_downloading"], check=True, env={
                **os.environ,
                "MM_TEST_MEDIA_URL": f"http://127.0.0.1:{server.server_port}/tone.wav?track=1&take=2",
                "MM_TEST_MEDIA_PAGE": page, "MM_TEST_MEDIA_OUTPUT": output, "MM_TEST_MEDIA_PROVIDER": provider_id,
                "MM_MEDIA_EXTRACTORS": json.dumps({"fixture-resolver": executable, provider_id: executable, "other": executable}),
            })
            subprocess.run(["node", "tests/native/extracted-video.mjs", str(provider), page, output], check=True)
        finally:
            server.shutdown()
            reader.join()
