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


def inspect(codec):
    adb("shell", "am", "force-stop", PACKAGE)
    adb("logcat", "-c")
    print(adb("shell", "am", "start", "-W", "-n", PACKAGE + "/dev.mediamanager.playback.ProjectionActivity",
              "--es", "eightK", codec))
    deadline = time.monotonic() + 140
    while True:
        log = adb("logcat", "-d", "-s", "MM8K:I", "AndroidRuntime:E", "libc:F")
        finished = "Finished Android codec inspection" in log
        crashed = "FATAL EXCEPTION" in log or "Fatal signal" in log
        if finished or crashed or time.monotonic() >= deadline:
            print(log, flush=True)
            if not finished or crashed:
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


# A decoder crash must not prevent the remaining formats from being exercised.
try:
    failed = [codec for codec in ENCODERS if not inspect(codec)]
    assert not failed, failed
finally:
    adb("shell", "am", "force-stop", PACKAGE)
if len(sys.argv) > 1:
    report = {"environment": "Android emulator", "commit": os.environ.get("GITHUB_SHA"),
              "width": WIDTH, "height": HEIGHT, "nominalFps": 60, "framesPerClip": 3,
              "sustainedFpsMeasured": False, "codecs": evidence}
    Path(sys.argv[1]).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
print("All four 8192 x 4096 10-bit streams match. Three frames per stream do not establish sustained 60 fps.")
