"""Serve the MVC transport and subtitle only to the authorized immersive session."""
import json
import os
import re
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


movie = Path(sys.argv[1]).read_bytes()
tracks = Path(sys.argv[2]).read_bytes()
caption_requests = []
# Only a +375 ms delay places this external cue on the paused 500 ms picture.
spatial_caption = b"1\n00:00:00,050 --> 00:00:00,300\nRemote subtitle\n\n"
reopened_caption = spatial_caption + b"2\n00:00:01,600 --> 00:00:02,600\nSecond picture\n\n"
requests = []
movie_agents = []
movie_referrers = []


class Stream(BaseHTTPRequestHandler):
    def do_GET(self):
        requests.append((self.command, self.path, self.headers.get("Range")))
        if self.path.startswith("/movie.ssif?grant="):
            movie_referrers.append((self.path, self.headers.get_all("Referer", [])))
            movie_agents.append((self.path, self.headers.get_all("User-Agent", [])))
        if self.path in ("/movie.ssif?grant=2", "/movie.ssif?grant=4", "/movie.ssif?grant=5", "/movie.ssif?grant=6",
                         "/movie.ssif?grant=8", "/movie.ssif?grant=8&renewed"):
            data, mime = movie, "video/mp2t"
        elif self.path == "/tracks.mkv?grant=7":
            data, mime = tracks, "video/x-matroska"
        elif self.path == "/subtitle.srt?grant=7":
            log = adb("logcat", "-d", "-s", "MMQuestStream:I")
            caption_requests.append(("Disabled the external caption" in log, "Re-enabling the external caption" in log))
            data, mime = b"1\n00:00:00,000 --> 00:00:59,000\nExternal caption\n\n", "application/x-subrip"
        elif self.path in ("/subtitle.srt?grant=4", "/subtitle.srt?grant=8"):
            data, mime = spatial_caption, "application/x-subrip"
        elif self.path == "/subtitle.srt?grant=8&renewed":
            data, mime = b"1\n00:00:01,600 --> 00:00:02,600\nRenewed caption\n\n", "application/x-subrip"
        elif self.path == "/subtitle.srt?grant=5":
            data, mime = reopened_caption, "application/x-subrip"
        else:
            self.send_error(403)
            return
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

    do_HEAD = do_GET


def adb(*args):
    return subprocess.check_output(["adb", *args], text=True, timeout=30).strip()


with ThreadingHTTPServer(("127.0.0.1", 0), Stream) as server:
    worker = threading.Thread(target=server.serve_forever)
    worker.start()
    port = None
    try:
        port = int(adb("reverse", "tcp:0", f"tcp:{server.server_port}"))
        adb("logcat", "-c")
        print(adb("shell", "am", "start", "-W", "-n",
                  "dev.mediamanager.surfacetest/dev.mediamanager.playback.NetworkHandoffActivity",
                  "--ei", "port", str(port)))
        deadline = time.monotonic() + 85
        while True:
            log = adb("logcat", "-d", "-s", "MMQuestStream:I", "MMOpenXR:W", "AndroidRuntime:E")
            done = "Returned and retired all eight remote grants" in log
            if done or "FATAL EXCEPTION" in log or time.monotonic() >= deadline:
                print(log, flush=True)
                assert done and "FATAL EXCEPTION" not in log
                assert log.count("Read remote eyes") == 11
                assert "Paused rewind restored the first red and blue pictures" in log
                assert log.count("Verified audio and caption selection on decoder") == 3
                assert re.search(r"Case 6 outcome=0 samples=\d+ time=0\.0 paused=true", log)
                assert "Case 3 outcome=403 " in log
                assert "Case 8 outcome=0 " in log
                assert re.search(r"Remote subtitle pixels at phase 0 = [1-9]\d+", log)
                assert "Remote subtitle pixels at phase 1 = 0" in log
                assert re.search(r"Restored both eyes and [1-9]\d+ visible caption pixels", log)
                assert len(set(re.findall(r"Bound owner pid=(\d+)", log))) == 1
                break
            time.sleep(0.5)
    finally:
        server.shutdown()
        worker.join()
        if port is not None:
            adb("reverse", "--remove", f"tcp:{port}")

assert not any("grant=1" in path for _, path, _ in requests), requests
assert set(caption_requests) == {(False, False), (True, True)}, caption_requests
renewed = [path for method, path, _ in requests if method == "GET" and "grant=8" in path]
for resource in ("movie.ssif", "subtitle.srt"):
    first = f"/{resource}?grant=8"
    second = first + "&renewed"
    assert first in renewed and second in renewed and renewed.index(first) < renewed.index(second), renewed
    assert first not in renewed[renewed.index(second):], renewed
assert sum(method == "GET" and path == "/tracks.mkv?grant=7" and bool(byte_range)
           for method, path, byte_range in requests) >= 3, requests
emby = "Emby/3.5.82 (Linux;Android 13) AndroidXMedia3/1.11.1"
jellyfin = "Jellyfin for Android/2.7.3 (Linux;Android 13) AndroidXMedia3/1.8.0"
for path, headers in movie_referrers:
    assert headers == (["https://media.example/"] if path == "/movie.ssif?grant=5" else []), (path, headers)
for path, headers in movie_agents:
    if path == "/movie.ssif?grant=3":
        assert not any(value in (emby, jellyfin) for value in headers), (path, headers)
    else:
        assert headers == [jellyfin if path == "/movie.ssif?grant=4" else emby], (path, headers)
for grant in (2, 4, 5, 6):
    assert any(method == "GET" and path == f"/movie.ssif?grant={grant}" and byte_range
               for method, path, byte_range in requests), requests
for grant in (2, 6):
    assert not any(path == f"/subtitle.srt?grant={grant}" for _, path, _ in requests), requests
assert sum(method == "GET" and path == "/movie.ssif?grant=6" for method, path, _ in requests) >= 2, requests
for grant in (4, 5):
    assert any(method == "GET" and path == f"/subtitle.srt?grant={grant}" for method, path, _ in requests), requests
assert any(path == "/movie.ssif?grant=3" for _, path, _ in requests), requests
assert sum(method == "GET" and path == "/subtitle.srt?grant=5" for method, path, _ in requests) >= 2, requests
cases = {1: "missing-runtime", 2: "revoked", 3: "http-denied", 4: "subtitle-delay",
         5: "display-return", 6: "paused-rewind", 7: "track-selection", 8: "address-renewal"}
outcomes = re.findall(r"Case (\d+) outcome=(\d+) samples=(\d+) time=([0-9.eE+-]+) paused=(true|false)", log)
assert sorted(int(row[0]) for row in outcomes) == sorted(cases), outcomes
if len(sys.argv) > 3:
    rows = [{"scenario": cases[int(case)], "outcome": int(outcome), "samples": int(samples),
             "time": float(position), "paused": paused == "true"} for case, outcome, samples, position, paused in outcomes]
    evidence = {"environment": "Android emulator", "commit": os.environ.get("GITHUB_SHA"), "xrCompositor": False,
                "sessions": rows, "eyePairs": log.count("Read remote eyes"),
                "captionPixels": [int(n) for n in re.findall(r"Received caption surface with (\d+) visible pixels", log)]}
    report = Path(sys.argv[3])
    report.parent.mkdir(parents=True, exist_ok=True)
    report.write_text(json.dumps(evidence, indent=2) + "\n", encoding="utf-8")
print("Verified remote SSIF ranges, timed external subtitles, track changes, paused rewind, decoder reattachment, OpenXR fallback, revocation and HTTP denial")
