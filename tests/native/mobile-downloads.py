"""Serve the same bounded download scenarios to the iOS and Android engines."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
import subprocess
import sys
import threading
from urllib.parse import urlsplit


DEVICE_PORT = 17823
BODY = bytes(i % 251 for i in range(131089))


class Transfers(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def log_request(self, code="-", size="-"):
        path = urlsplit(self.path).path
        if path in {"/login", "/auth", "/ok", "/redirect", "/denied", "/short", "/pending", "/release"}:
            print("Transfer fixture", path, code, flush=True)

    def do_GET(self):
        path = urlsplit(self.path).path
        self.server.visits.add(path)
        if path == "/lease.mkv":
            movie = self.server.movie.read_bytes()
            interval = re.fullmatch(r"bytes=(\d+)-(\d*)", self.headers.get("Range", ""))
            start = int(interval[1]) if interval else 0
            end = min(len(movie) - 1, int(interval[2])) if interval and interval[2] else len(movie) - 1
            if start > end:
                self.send_error(416)
                return
            self.send_response(206 if interval else 200)
            self.send_header("Content-Type", "video/x-matroska")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(end - start + 1))
            if interval:
                self.send_header("Content-Range", f"bytes {start}-{end}/{len(movie)}")
            self.end_headers()
            try:
                self.wfile.write(movie[start:end + 1])
            except (BrokenPipeError, ConnectionResetError):
                pass  # Seeking and revocation interrupt active requests.
        elif path == "/login":
            # A real first-party page owns the WebKit cookie partition.
            page = (b'<!doctype html><meta name="viewport" content="width=device-width">'
                    b'<body style="color:white;background:black"><p role="status">Ready</p>'
                    b'<script>window.webkit?.messageHandlers?.surface?.postMessage("Ready")</script>')
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Set-Cookie", "fixture=login; Path=/; HttpOnly")
            self.send_header("Content-Length", str(len(page)))
            self.end_headers()
            self.wfile.write(page)
        elif path == "/auth" and "fixture=login" not in self.headers.get("Cookie", ""):
            self.send_error(403)
        elif path in ("/auth", "/redirect"):
            self.send_response(302)
            if path == "/auth":
                self.send_header("Set-Cookie", "fixture=isolated; Path=/; HttpOnly")
            self.send_header("Location", ("/ok" if path == "/auth" else "/denied") + "?ticket=private")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", "0")
            self.end_headers()
        elif path == "/ok" and "fixture=isolated" not in self.headers.get("Cookie", ""):
            self.send_error(403)
        elif path in ("/ok", "/short", "/pending"):
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", 'attachment; filename="signed.bin"')
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(BODY)))
            self.end_headers()
            self.wfile.write(BODY[:-1])
            self.wfile.flush()
            if path == "/pending" and not self.server.release.wait(60):
                return
            if path != "/short":
                try:
                    self.wfile.write(BODY[-1:])
                except (BrokenPipeError, ConnectionResetError):
                    if path != "/pending":
                        raise
        elif path == "/release":
            self.server.release.set()
            self.send_response(204)
            self.end_headers()
        else:
            self.send_error(404)


def main(platform, command):
    assert platform in ("ios", "android", "android-movie")
    # The iOS simulator shares the host loopback. Android's reverse tunnel
    # can keep the WebView origin fixed while the runner allocates a free port.
    android = platform.startswith("android")
    host_port = 0 if android else DEVICE_PORT
    with ThreadingHTTPServer(("127.0.0.1", host_port), Transfers) as server:
        server.visits = set()
        server.movie = Path(".test-output/tauri-tracks.mkv" if android else ".test-input/ios-native/software.mkv")
        server.release = threading.Event()
        thread = threading.Thread(target=server.serve_forever)
        forward = ["adb", "reverse"]
        port = f"tcp:{DEVICE_PORT}"
        if android:
            subprocess.run([*forward, port, f"tcp:{server.server_port}"], check=True)
        thread.start()
        try:
            subprocess.run(command, check=True)
            if platform == "android-movie":
                assert server.visits == {"/lease.mkv"}, server.visits
                return
            missing = {"/login", "/auth", "/ok", "/redirect", "/short", "/pending", "/release"} - server.visits
            if missing or "/denied" in server.visits:
                raise AssertionError(f"Unexpected transfer endpoints visited: {sorted(server.visits)}")
            print(f"{platform}: authenticated redirect, permission denial, short body and cancellation passed")
        finally:
            server.release.set()
            server.shutdown()
            thread.join()
            if android:
                subprocess.run([*forward, "--remove", port], check=True)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2:])
