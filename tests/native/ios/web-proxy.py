"""Authenticated loopback proxy for WebKit on iOS and macOS.

The reserved host has no DNS record. Its page, subresource and download
are only available inside this fixture's authenticated proxy connection.
"""
from base64 import b64encode
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import subprocess
import sys
import threading
from urllib.parse import urlsplit


HOST = "web-proxy.invalid:17825"
AUTH = "Basic " + b64encode(b"fixture:token").decode("ascii")


class WebProxy(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    tunneled = False

    def log_message(self, *_):
        pass

    def authorize(self):
        if self.headers.get("Proxy-Authorization") == AUTH:
            return True
        self.send_response(407)
        self.send_header("Proxy-Authenticate", 'Basic realm="WebKit fixture"')
        self.send_header("Content-Length", "0")
        self.send_header("Connection", "close")
        self.end_headers()
        return False

    def do_CONNECT(self):
        if self.path != HOST or self.tunneled:
            self.send_error(403)
            return
        if not self.authorize():
            return
        self.send_response_only(200, "Connection Established")
        self.end_headers()
        self.tunneled = True

    def do_GET(self):
        target = urlsplit(self.path)
        if self.headers.get("Host") != HOST or self.headers.get("Authorization"):
            self.send_error(403)
            return
        if self.tunneled:
            if target.netloc or self.headers.get("Proxy-Authorization"):
                self.send_error(403)
                return
        elif target.netloc != HOST:
            self.send_error(403)
            return
        elif not self.authorize():
            return
        self.server.visits.add(target.path)
        if target.path == "/":
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Set-Cookie", "profile=isolated; Path=/; HttpOnly")
            body = b'<!doctype html><title>Loading</title><script src="/page.js"></script>'
        elif "profile=isolated" not in self.headers.get("Cookie", ""):
            self.send_error(403)
            return
        elif target.path == "/page.js":
            self.send_response(200)
            self.send_header("Content-Type", "application/javascript")
            body = b'document.title = "Proxied"'
        elif target.path == "/download":
            self.send_response(302)
            self.send_header("Location", "/attachment?ticket=private")
            body = b""
        elif target.path == "/attachment":
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", 'attachment; filename="proxied.bin"')
            body = b"authenticated WKDownload"
        else:
            self.send_error(404)
            return
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 17824), WebProxy) as server:
        server.visits = set()
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            subprocess.run(sys.argv[2:], check=True)
            expected = {"/", "/page.js"}
            if sys.argv[1] == "ios":
                expected.update({"/download", "/attachment"})
            if missing := expected - server.visits:
                raise AssertionError(f"WebKit skipped authenticated requests: {sorted(missing)}")
            print("WebKit proxy requests verified:", ", ".join(sorted(expected)))
        finally:
            server.shutdown()
            thread.join()
