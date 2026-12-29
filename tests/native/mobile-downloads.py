"""Serve the same bounded download scenarios to the iOS and Android engines."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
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
        if path == "/login":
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
    assert platform in ("ios", "android")
    # The iOS simulator shares the host loopback. Android's reverse tunnel
    # can keep the WebView origin fixed while the runner allocates a free port.
    host_port = 0 if platform == "android" else DEVICE_PORT
    with ThreadingHTTPServer(("127.0.0.1", host_port), Transfers) as server:
        server.visits = set()
        server.release = threading.Event()
        thread = threading.Thread(target=server.serve_forever)
        forward = ["adb", "reverse"]
        port = f"tcp:{DEVICE_PORT}"
        if platform == "android":
            subprocess.run([*forward, port, f"tcp:{server.server_port}"], check=True)
        thread.start()
        try:
            subprocess.run(command, check=True)
            missing = {"/login", "/auth", "/ok", "/redirect", "/short", "/pending", "/release"} - server.visits
            if missing or "/denied" in server.visits:
                raise AssertionError(f"Unexpected transfer endpoints visited: {sorted(server.visits)}")
            print(f"{platform}: authenticated redirect, permission denial, short body and cancellation passed")
        finally:
            server.release.set()
            server.shutdown()
            thread.join()
            if platform == "android":
                subprocess.run([*forward, "--remove", port], check=True)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2:])
