"""Verify native timeline pixels and capture actual HTTP windows for paused playback."""
import base64
import os
import re
import subprocess
import sys
import tempfile
import threading
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class Fixture(BaseHTTPRequestHandler):
    def do_GET(self):
        proxy = self.headers.get_all("Proxy-Authorization", [])
        if self.path == "http://preview.invalid:8400/proxied.mkv":
            expected = "Basic " + base64.b64encode(b"timeline:fixture@host").decode("ascii")
            if proxy != [expected] or self.headers.get("Host") != "preview.invalid:8400":
                failures.append("Incorrect upstream proxy authentication or host")
                self.send_error(403)
                return
            self.path = "/proxied.mkv"
        elif proxy or self.path == "/proxied.mkv":
            failures.append("Leaked proxy credentials or skipped proxy")
            self.send_error(403)
            return
        if self.path in captions:
            caption_requests.append(self.path)
            data = captions[self.path]
            start = int(re.fullmatch(r"bytes=(\d+)-", self.headers.get("Range", "bytes=0-"))[1])
            self.send_response(206 if "Range" in self.headers else 200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(len(data) - start))
            if "Range" in self.headers:
                self.send_header("Content-Range", f"bytes {start}-{len(data)-1}/{len(data)}")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data[start:])
            return
        if self.path not in primary_paths:
            failures.append(self.path)
            self.send_error(404)
            return
        if (self.headers.get("User-Agent") != "Timeline Viewer/1.0"
                or self.headers.get("Referer") != "https://player.example/film"
                or self.headers.get("Origin") != "https://player.example"):
            failures.append("Playback headers changed")
            self.send_error(403)
            return
        header = self.headers.get("Range", "")
        requested = re.fullmatch(r"bytes=(\d+)-(\d*)", header)
        start = int(requested[1]) if requested else 0
        end = min(len(movie) - 1, int(requested[2])) if requested and requested[2] else len(movie) - 1
        probe = bool(requested and start and requested[2])
        if probe:
            probes.append(self.path)
            print("Timeline", self.path, header, flush=True)
            if not (256 * 1024 <= end - start + 1 <= 512 * 1024 and movie[start:start + 4] == b"\x1fC\xb6u"):
                failures.append(header)
                self.send_error(416)
                return
            if self.path == "/limited.mkv":
                self.send_error(429)
                return
        elif self.command == "GET":
            primary.append(self.path)
        self.send_response(206 if requested else 200)
        self.send_header("Content-Type", "video/x-matroska")
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        if self.path in ("/movie.mkv", "/etag.mkv", "/missing.mkv", "/duplicates.mkv", "/ambiguous.mkv"):
            if not (probe and self.path == "/missing.mkv"):
                self.send_header("ETag", '"two"' if probe and self.path == "/etag.mkv" else '"one"')
            if (probe and self.path == "/duplicates.mkv") or self.path == "/ambiguous.mkv":
                self.send_header("ETag", '"one"')
        if probe and self.path == "/appeared.mkv":
            self.send_header("ETag", '"one"')
        if self.path in ("/movie.mkv", "/modified.mkv"):
            stamp = "07" if probe and self.path == "/modified.mkv" else "06"
            self.send_header("Last-Modified", f"Sun, 06 Nov 1994 08:49:{stamp} GMT")
        if probe and self.path == "/compact.mkv":
            self.send_header("X-Stream-Window-Range", f"bytes {start}-{end}/{len(movie)}")
        if requested:
            total = len(movie) + int(probe and self.path == "/changed.mkv")
            self.send_header("Content-Range", f"bytes {start}-{end}/{total}")
        self.end_headers()
        if self.command == "HEAD":
            return
        # The primary stream cannot reach the distant keyframe during the test.
        # Keep its connection alive so the player does not have to retry.
        try:
            if not probe:
                self.wfile.write(movie[start:min(start + 2 * 1024 * 1024, end + 1)])
                self.connection.settimeout(45)
                self.connection.recv(1)
            elif self.path in ("/slow.mkv", "/cancel.mkv"):
                self.wfile.write(movie[start:start + 1])
                (root / (self.path[1:] + ".read")).touch()
                self.connection.settimeout(5)
                try:
                    self.connection.recv(1)
                finally:
                    (root / (self.path[1:] + ".closed")).touch()
            else:
                self.wfile.write(movie[start:end + 1])
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    do_HEAD = do_GET


def check_pixel(name, channel):
    image = (root / name).read_text(encoding="ascii")
    assert image.startswith("data:image/png;base64,")
    data = base64.b64decode(image.split(",", 1)[1], validate=True)
    assert int.from_bytes(data[16:20], "big") == 160
    assert int.from_bytes(data[20:24], "big") == 90
    pixel = subprocess.check_output(["ffmpeg", "-v", "error", "-i", "pipe:0", "-frames:v", "1",
                                     "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"], input=data)
    assert len(pixel) == 3 and pixel[channel] > 170 and max(pixel[:channel] + pixel[channel + 1:]) < 70, (name, pixel)


probe_paths = ["/movie.mkv", "/cancel.mkv", "/slow.mkv", "/changed.mkv", "/limited.mkv",
               "/etag.mkv", "/missing.mkv", "/duplicates.mkv", "/modified.mkv", "/compact.mkv",
               "/plain.mkv", "/appeared.mkv", "/proxied.mkv"]
primary_paths = probe_paths + ["/ambiguous.mkv", "/subtitles.mkv"]
probes, primary, failures = [], [], []
with tempfile.TemporaryDirectory() as work:
    root = Path(work)
    path = root / "Scene change.mkv"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i",
                    "color=lime:s=320x180:r=8,drawbox=w=iw:h=ih:color=blue:t=fill:enable='gte(t,40)'",
                    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", "90", "-c:v", "ffv1",
                    "-g", "1", "-threads", "1", "-c:a", "pcm_s16le", "-cluster_time_limit", "1000",
                    "-cues_to_front", "1", str(path)], check=True)
    movie = path.read_bytes()
    subprocess.run(["node", "tests/native/remote-subtitles.mjs", work], check=True)
    captions = {"/film.idx?grant=index": (root / "film.idx").read_bytes(),
                "/film.smi?grant=languages": (
                    b"<SAMI><HEAD><STYLE><!-- .en {Name: Main; lang: en} .fr {Name: Reply; lang: fr} -->"
                    b"</STYLE></HEAD><BODY><SYNC Start=0><P Class=en>Here<P Class=fr>Ici"
                    b"<SYNC Start=4000><P Class=en>&nbsp;<P Class=fr>&nbsp;</BODY></SAMI>"),
                "/film.mka?grant=audio": (root / "film.mka").read_bytes(),
                "/film.sub?grant=data,lang=all": (root / "film.sub").read_bytes(),
                "/last.srt?grant=text": b"1\n00:00:00,000 --> 00:00:03,000\nText\n\n"}
    caption_requests = []
    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            url = f"http://127.0.0.1:{server.server_port}"
            env = {**os.environ, "NATIVE_TIMELINE_URL": url, "NATIVE_TIMELINE_DIR": work}
            for key in ("no_proxy", "NO_PROXY"):
                env[key] = ",".join(filter(None, (os.environ.get(key), "preview.invalid")))
            code = subprocess.call(sys.argv[1:], env=env)
        finally:
            server.shutdown()
            thread.join()
    if code:
        sys.exit(code)
    assert not failures, failures
    assert set(caption_requests) == set(captions), caption_requests
    assert Counter(probes) == Counter(probe_paths), probes
    assert Counter(primary) == Counter(primary_paths), primary
    check_pixel("cached.txt", 1)
    check_pixel("local.txt", 2)
    check_pixel("remote.txt", 2)
    check_pixel("plain.txt", 2)
    check_pixel("proxied.txt", 2)
