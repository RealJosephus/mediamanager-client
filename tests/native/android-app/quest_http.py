"""Forward a byte-range media fixture to the Android emulator over its private loopback."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import re
import subprocess
import threading


class MediaRequest(BaseHTTPRequestHandler):
    def send_media(self, data, mime):
        start, end = 0, len(data) - 1
        partial = self.headers.get("Range")
        if partial:
            match = re.fullmatch(r"bytes=(\d+)-(\d*)", partial)
            if not match or int(match[1]) > min(end, int(match[2] or end)):
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{len(data)}")
                self.end_headers()
                return
            start, end = int(match[1]), min(end, int(match[2] or end))
        self.send_response(206 if partial else 200)
        if partial:
            self.send_header("Content-Range", f"bytes {start}-{end}/{len(data)}")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(end - start + 1))
        self.end_headers()
        if self.command == "GET":
            try:
                self.wfile.write(data[start:end + 1])
            except (BrokenPipeError, ConnectionResetError):
                pass  # The player changed ranges or closed the decoder.

    def do_HEAD(self):
        self.do_GET()


def adb(*args):
    return subprocess.check_output(["adb", *args], text=True, timeout=30).strip()


@contextmanager
def forward(handler):
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        worker = threading.Thread(target=server.serve_forever)
        worker.start()
        port = None
        try:
            port = int(adb("reverse", "tcp:0", f"tcp:{server.server_port}"))
            yield port
        finally:
            server.shutdown()
            worker.join()
            if port is not None:
                adb("reverse", "--remove", f"tcp:{port}")
