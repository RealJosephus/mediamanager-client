"""Measure one continuous Android playback session. This cannot generate a Quest device receipt."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time


movie, output = map(Path, sys.argv[1:])
package = "dev.mediamanager.depthtest"
size = movie.stat().st_size
requests = []


class Movie(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/session.mkv":
            self.send_error(404)
            return
        header = self.headers.get("Range")
        start, end = 0, size - 1
        if header:
            match = re.fullmatch(r"bytes=(\d+)-(\d*)", header)
            if not match or int(match[1]) > min(end, int(match[2] or end)):
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.end_headers()
                return
            start, end = int(match[1]), min(end, int(match[2] or end))
        self.send_response(206 if header else 200)
        if header:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Type", "video/x-matroska")
        self.send_header("Content-Length", str(end - start + 1))
        self.send_header("Accept-Ranges", "bytes")
        self.end_headers()
        if self.command == "HEAD":
            return
        requests.append((start, end, bool(header)))
        try:
            with movie.open("rb") as stream:
                stream.seek(start)
                while stream.tell() <= end:
                    block = stream.read(min(65536, end + 1 - stream.tell()))
                    if not block:
                        raise EOFError("Short session file")
                    self.wfile.write(block)
        except (BrokenPipeError, ConnectionResetError):
            pass  # The player changed ranges or closed the stream.

    do_HEAD = do_GET


def adb(*args):
    return subprocess.check_output(["adb", *args], text=True, timeout=40).strip()


def record(port):
    adb("shell", "am", "force-stop", package)
    adb("logcat", "-c")
    # Stream to the runner so the measurements do not depend on logcat ring size.
    path = output / "session.log"
    with path.open("wb") as target, path.open() as source:
        logger = subprocess.Popen(["adb", "logcat", "-v", "raw", "-s", "MMDepthPlayback:I",
                                   "MMDepthSoak:D", "AndroidRuntime:E", "libc:F"], stdout=target)
        try:
            print(adb("shell", "am", "start", "-W", "-n", package + "/dev.mediamanager.playback.DepthPlaybackActivity",
                      "--ei", "soakPort", str(port)), flush=True)
            started = time.monotonic()
            next_report = started + 30
            latest = None
            partial = ""
            while time.monotonic() - started < 2460:
                assert logger.poll() is None, "Device logging stopped"
                time.sleep(2)
                lines = (partial + source.read()).split("\n")
                partial = lines.pop()
                for line in lines:
                    if line.startswith("{"):
                        latest = json.loads(line)
                    if "Returned long network session" in line:
                        print(line, flush=True)
                        return
                    if any(s in line for s in ("FATAL EXCEPTION", "Fatal signal", "Failed libmpv")):
                        raise RuntimeError("The Android playback process failed")
                if time.monotonic() >= next_report:
                    elapsed = round(time.monotonic() - started)
                    next_report += 60
                    for process in (package, package + ":immersive"):
                        report = adb("shell", "dumpsys", "meminfo", process)
                        with (output / "memory.txt").open("a") as log:
                            log.write(f"\n{elapsed} s {process}\n{report}\n")
                    if latest:
                        print(elapsed, "seconds of Android playback", {k: latest[k] for k in (
                            "picturePtsUs", "audioPtsUs", "completed", "eyePairs", "monoPairs", "thermalStatus")}, flush=True)
            raise TimeoutError("The network session did not finish")
        finally:
            logger.terminate()
            logger.wait(timeout=10)
            print("\n".join(path.read_text().splitlines()[-6:]), flush=True)
            adb("shell", "am", "force-stop", package)


def verify():
    rows = [json.loads(line) for line in (output / "session.log").read_text().splitlines() if line.startswith("{")]
    assert rows and rows[0]["paused"] and rows[0]["depthPtsUs"] == rows[0]["picturePtsUs"] == 0
    assert rows[0]["inverseDepthHigh"] > rows[0]["inverseDepthLow"] > 0
    assert len({r["sessionNs"] for r in rows}) == 1
    assert any(partial for _, _, partial in requests), requests
    for r in rows:
        assert r["xrFrames"] == r["interruptions"] == 0, r
        assert r["plugin"] == "zipdepth" and r["depthActive"] and r["hardwareDecoder"] == "mediacodec"
        assert (r["sourceWidth"], r["sourceHeight"], r["modelWidth"], r["modelHeight"]) == (512, 288, 512, 288)
        assert r["periodUs"] == r["audioDelayUs"] == r["subtitleDelayUs"] == 40000
        assert 0 <= r["thermalStatus"] <= 6 and 0 <= r["maxDepthAgeUs"] <= 80000
        assert 0 <= r["monoPairs"] <= r["eyePairs"]
        assert 0 <= r["lateResults"] <= r["completed"] <= r["submitted"] <= r["captured"]
        if r["depthPtsUs"] is not None:
            assert 0 <= r["picturePtsUs"] - r["depthPtsUs"] <= 80000, r
    for a, b in zip(rows, rows[1:]):
        assert 0 < b["uptimeNs"] - a["uptimeNs"] < 15_000_000_000, (a, b)
        for key in ("captured", "submitted", "completed", "cuts", "eyePairs", "monoPairs", "lateResults", "picturePtsUs"):
            assert b[key] >= a[key], (key, a[key], b[key])
    playing = [r for r in rows if not r["paused"] and r["audioPtsUs"] is not None]
    first, last = playing[0], playing[-1]
    elapsed = (last["uptimeNs"] - first["uptimeNs"]) / 1e9
    assert elapsed >= 1800 and last["audioPtsUs"] - first["audioPtsUs"] >= 1_800_000_000
    assert last["picturePtsUs"] - first["picturePtsUs"] >= 1_800_000_000
    assert last["completed"] > first["completed"] and last["cuts"] > first["cuts"]
    # A slow software GPU can miss the presentation window for nearly every
    # inference. Report every fallback and the actual timing, including outliers.
    offsets = [abs(r["audioPtsUs"] - (r["audioSampleNs"] - r["pictureQueuedNs"]) / 1000 - r["picturePtsUs"])
               for r in playing]
    result = dict(commit=os.environ["GITHUB_SHA"], device="Android 16 x86_64 emulator", xrFrames=0,
                  elapsedSeconds=elapsed, samples=len(rows), rangeRequests=sum(p for _, _, p in requests),
                  thermalStates=sorted({r["thermalStatus"] for r in rows}), maxAbsoluteAudioToQueueUs=max(offsets),
                  **{k: rows[-1][k] for k in ("cuts", "captured", "completed", "monoPairs", "eyePairs", "lateResults",
                                             "discontinuities", "maxDepthAgeUs", "maxInferenceMs", "maxDeliveryMs")})
    report = json.dumps(result, indent=2)
    print(report)
    (output / "emulator.json").write_text(report + "\n")
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
        summary.write("\n### Android emulator network playback\n\nNo XR compositor or physical headset was present.\n\n~~~json\n"
                      + report + "\n~~~\n")


with ThreadingHTTPServer(("127.0.0.1", 0), Movie) as server:
    worker = threading.Thread(target=server.serve_forever)
    worker.start()
    port = None
    try:
        port = int(adb("reverse", "tcp:0", f"tcp:{server.server_port}"))
        record(port)
        verify()
    finally:
        server.shutdown()
        worker.join()
        if port is not None:
            adb("reverse", "--remove", f"tcp:{port}")
