"""Verify three 10-bit 8K pictures per codec on the Android runner, independently of display throughput."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from headset_8k import ENCODERS, WIDTH, HEIGHT, encode, source

sys.path.insert(0, str(Path(__file__).with_name("android-app")))
from quest_http import MediaRequest, forward


REMOTE = "/data/local/tmp/mediamanager-codecs"
PACKAGE = "dev.mediamanager.surfacetest"


def adb(*args, **kwargs):
    return subprocess.check_output(["adb", *args], timeout=100, **kwargs).decode().strip()


def fingerprints(report):
    assert "#dimensions 0: 8192x4096" in report and "#tb 0: 1/60" in report, report
    frames = [line.split(",") for line in report.splitlines() if line and not line.startswith("#")]
    assert len(frames) == 3 and len({f[5].strip() for f in frames}) == 3, frames
    for i, frame in enumerate(frames):
        assert list(map(int, frame[:5])) == [0, i, i, 1, WIDTH * HEIGHT * 3], frame
    return [f[5].strip() for f in frames]


def verify(path, codec):
    movie = path.parent / f"headset-{codec}.mp4"
    decoder = encode(path, codec, movie)
    options = ["-nostdin", "-v", "error", "-xerror", "-threads", "2", "-c:v", decoder, "-i"]
    output = ["-map", "0:v:0", "-threads", "1", "-fps_mode", "passthrough", "-pix_fmt", "+yuv420p10le",
              "-c:v", "rawvideo", "-f", "framehash", "-hash", "sha256", "-"]
    expected = fingerprints(subprocess.check_output(["ffmpeg", *options, movie, *output], text=True))
    adb("push", movie, REMOTE + "/")
    actual = fingerprints(adb("shell", "env", "LD_LIBRARY_PATH=" + REMOTE, REMOTE + "/ffmpeg",
                              *options, REMOTE + "/" + movie.name, *output))
    assert actual == expected, (codec, actual, expected)
    print(codec, "Android decoded SHA-256", actual, flush=True)
    # Keep the application-private copy identical to the one tested by libavcodec.
    target = "files/" + movie.name
    # Redirect the already-pushed file on Android. Wait for the remote shell's
    # exit status before hashing, even when the file spans several ADB writes.
    adb("shell", f"run-as {PACKAGE} sh -c 'cat > {target}' < {REMOTE}/{movie.name}")
    expected_hash = hashlib.sha256(movie.read_bytes()).hexdigest()
    stored_hash = adb("shell", "run-as", PACKAGE, "sha256sum", target).split()[0]
    assert stored_hash == expected_hash, (codec, stored_hash, expected_hash)
    return {"fileSha256": stored_hash, "decoder": decoder, "yuv420p10leSha256": actual}


with tempfile.TemporaryDirectory() as work:
    raw = Path(work) / "stereo.yuv"
    source(raw)
    evidence = {name: verify(raw, name) for name in ENCODERS}
    encoded = {name: (raw.parent / f"headset-{name}.mp4").read_bytes() for name in ENCODERS}


def inspect(codec):
    adb("shell", "am", "force-stop", PACKAGE)
    adb("logcat", "-c")
    print(adb("shell", "am", "start", "-W", "-n", PACKAGE + "/dev.mediamanager.playback.ProjectionActivity",
              "--es", "eightK", codec, "--ez", "recreate", "true" if codec == "av1" else "false"))
    # A native abort in an unrelated system daemon (e.g. traced) is not
    # a decoder crash. Follow only the original activity process, including
    # its render and codec threads. A restart cannot complete this inspection.
    pid = adb("shell", "pidof", "-s", PACKAGE)
    assert pid.isdecimal(), pid
    deadline = time.monotonic() + 140
    while True:
        log = adb("logcat", "--pid=" + pid, "-d", "-s", "MM8K:I", "AndroidRuntime:E", "libc:F")
        finished = "Finished Android codec inspection" in log
        crashed = "FATAL EXCEPTION" in log or "Fatal signal" in log
        if finished or crashed or time.monotonic() >= deadline:
            print(log, flush=True)
            if not finished or crashed:
                return False
            if log.count("Starting Android codec inspection " + codec) != 1 or log.count("Finished Android codec inspection") != 1:
                return False
            if codec == "av1" and "Reattached to Android codec inspection" not in log:
                return False
            if f"{codec} MediaCodec delivered all 3 pictures in presentation order" in log:
                info = re.search(rf"{codec} MediaCodec (\S+) hardwareAccelerated=(true|false)", log)
                pts = [int(value) for value in re.findall(r"Verified decoder surface timeUs=(\d+)", log)]
                if not info or len(pts) != 3:
                    return False
                evidence[codec]["surface"] = {"output": "MediaCodec", "name": info[1],
                                              "hardwareAccelerated": info[2] == "true", "ptsUs": pts}
                return True
            if f"{codec} gpu-next displayed all three full-size pictures and restored the first" in log:
                eyes = [{"frame": int(frame), "leftArgb": left, "rightArgb": right} for frame, left, right in
                        re.findall(rf"{codec} picture (\d+) eyes ([0-9a-f]+) ([0-9a-f]+)", log)]
                if [row["frame"] for row in eyes] != [0, 1, 2, 0]:
                    return False
                evidence[codec]["surface"] = {"output": "gpu-next", "hardwareAccelerated": False, "eyes": eyes}
                return True
            return False
        time.sleep(1)


def network(codec):
    movie = encoded[codec]
    assert hashlib.sha256(movie).hexdigest() == evidence[codec]["fileSha256"]
    requests = []

    class Movie(MediaRequest):
        def do_GET(self):
            valid = self.path == "/movie.mp4?grant=9"
            requests.append((self.command, valid, self.headers.get("Range")))
            if not valid:
                self.send_error(403)
                return
            self.send_media(movie, "video/mp4")

    adb("shell", "am", "force-stop", PACKAGE)
    adb("logcat", "-c")
    with forward(Movie) as port:
        print(codec, adb("shell", "am", "start", "-W", "-n",
                         PACKAGE + "/dev.mediamanager.playback.NetworkHandoffActivity",
                         "--ei", "port", str(port), "--ez", "eightK", "true"), flush=True)
        deadline = time.monotonic() + 165
        while True:
            log = adb("logcat", "-d", "-s", "MMQuestStream:I", "AndroidRuntime:E", "libc:F")
            done = "Returned the paused 8K movie" in log
            crashed = "FATAL EXCEPTION" in log or "Fatal signal" in log
            if done or crashed or time.monotonic() >= deadline:
                print(log, flush=True)
                if crashed or not done:
                    return False
                break
            time.sleep(0.5)
    ranges = [header for method, valid, header in requests if method == "GET" and valid and header]
    eyes = [{"frame": int(frame), "leftArgb": left, "rightArgb": right} for frame, left, right in
            re.findall(r"8K pair (\d+) eyes ([0-9a-f]+) ([0-9a-f]+)", log)]
    clock = re.search(r"Case 9 outcome=0 samples=(\d+) time=0\.0 paused=true", log)
    if not clock or [row["frame"] for row in eyes] != [0, 1, 2, 0] or not all(valid for _, valid, _ in requests):
        return False
    if not any(re.fullmatch(r"bytes=0-\d*", header) for header in ranges):
        return False
    evidence[codec]["network"] = {"ranges": ranges, "eyes": eyes, "samples": int(clock[1]),
                                  "finalTime": 0, "paused": True, "xrCompositor": False}
    return True


# A decoder crash must not prevent the remaining formats from being exercised.
try:
    failed = [(test.__name__, codec) for test in (inspect, network) for codec in ENCODERS if not test(codec)]
finally:
    adb("shell", "am", "force-stop", PACKAGE)
if len(sys.argv) > 1:
    report = {"environment": "Android emulator", "commit": os.environ.get("GITHUB_SHA"),
              "width": WIDTH, "height": HEIGHT, "nominalFps": 60, "framesPerClip": 3,
              "sustainedFpsMeasured": False, "codecs": evidence}
    path = Path(sys.argv[1])
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
assert not failed, failed
print("Verified all four 8192 x 4096 10-bit movies locally and over HTTP. Three frames do not establish sustained 60 fps.")
