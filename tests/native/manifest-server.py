"""Serve extensionless tuner URLs alongside the local HLS and DASH fixtures."""
import os
import re
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit


root = Path(os.environ["NATIVE_MANIFEST_FIXTURES"])
assets = {"/" + path.name: path for path in root.iterdir() if path.is_file()}
assets["/channel"] = assets["/master.m3u8"]
assets["/manifest"] = assets["/master.mpd"]
types = {".m3u8": "application/vnd.apple.mpegurl", ".mpd": "application/dash+xml",
         ".flac": "audio/flac", ".ts": "video/mp2t", ".mp4": "video/mp4", ".m4s": "video/iso.segment"}


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        file = assets.get(urlsplit(self.path).path)
        if not file:
            self.send_error(404)
            return
        referrer = self.headers.get("Referer")
        if file.name.startswith("split-") and referrer != "https://media.example/":
            self.send_error(403, "Missing source referrer")
            return
        if file.suffix == ".flac" and referrer is not None:
            self.send_error(403, "Previous source referrer leaked")
            return
        data = file.read_bytes()
        start, end = 0, len(data) - 1
        partial = self.headers.get("Range")
        if partial:
            match = re.fullmatch(r"bytes=(\d+)-(\d*)", partial)
            if not match:
                self.send_error(416)
                return
            start = int(match[1])
            end = min(end, int(match[2] or end))
            if start > end:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{len(data)}")
                self.end_headers()
                return
        self.send_response(206 if partial else 200)
        if partial:
            self.send_header("Content-Range", f"bytes {start}-{end}/{len(data)}")
        self.send_header("Content-Type", types[file.suffix])
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data[start:end + 1])

    do_HEAD = do_GET


with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    try:
        url = f"http://127.0.0.1:{server.server_port}"
        sys.exit(subprocess.call(sys.argv[1:], env={**os.environ, "NATIVE_MANIFEST_URL": url}))
    finally:
        server.shutdown()
        thread.join()
