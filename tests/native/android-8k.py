"""Verify three 10-bit 8K pictures per codec on the Android runner, independently of display throughput."""
from array import array
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time


WIDTH, HEIGHT = 8192, 4096
REMOTE = "/data/local/tmp/mediamanager-codecs"
PACKAGE = "dev.mediamanager.surfacetest"
# Encode three distinct stereo pictures at the nominal rate. No pixel conversion
# is allowed in either decoder. Each decoded YUV420P10 picture spans 96 MiB.
ENCODERS = {
    "hevc": ("hevc", "libx265 -preset ultrafast -crf 12 -tag:v hvc1 -x265-params pools=2:frame-threads=1:bframes=0:log-level=error"),
    "av1": ("libdav1d", "libaom-av1 -cpu-used 8 -tiles 4x2 -row-mt 1 -lag-in-frames 0 -crf 16 -b:v 0"),
    "vp9": ("vp9", "libvpx-vp9 -deadline good -cpu-used 5 -row-mt 1 -tile-columns 2 -lag-in-frames 0 -b:v 0 -crf 12"),
    "h264": ("h264", "libx264 -preset ultrafast -crf 12 -profile:v high10 -bf 0"),
}


def source(path):
    assert sys.byteorder == "little"
    with path.open("wb") as stream:
        for frame in range(3):
            for plane in range(3):
                w, h = (WIDTH, HEIGHT) if not plane else (WIDTH // 2, HEIGHT // 2)
                for band in range(16):
                    # Ramps in opposite directions, unequal chroma and a moving seam.
                    left = array("H", (64 + (x // 5 + 37 * band + frame * 131 + plane * 227) % 876
                                       for x in range(w // 2)))
                    right = array("H", (940 - v + plane * 19 for v in reversed(left)))
                    stream.write((left + right).tobytes() * (h // 16))
    assert path.stat().st_size == 3 * WIDTH * HEIGHT * 3


def adb(*args, **kwargs):
    return subprocess.check_output(["adb", *args], timeout=100, **kwargs).decode().strip()


def fingerprints(report):
    assert "#dimensions 0: 8192x4096" in report and "#tb 0: 1/60" in report, report
    frames = [line.split(",") for line in report.splitlines() if line and not line.startswith("#")]
    assert len(frames) == 3 and len({f[5].strip() for f in frames}) == 3, frames
    for i, frame in enumerate(frames):
        assert list(map(int, frame[:5])) == [0, i, i, 1, WIDTH * HEIGHT * 3], frame
    return [f[5].strip() for f in frames]


def verify(path, codec, decoder, encoder):
    movie = path.parent / f"headset-{codec}.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "rawvideo", "-pixel_format", "yuv420p10le",
                    "-video_size", f"{WIDTH}x{HEIGHT}", "-framerate", "60", "-i", path, "-threads", "2",
                    "-c:v", *encoder.split(), "-pix_fmt", "+yuv420p10le", "-video_track_timescale", "60000",
                    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", movie],
                   check=True, timeout=180)
    stream = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_streams", "-of", "json", movie]))["streams"][0]
    assert (stream["codec_name"], stream["width"], stream["height"], stream["pix_fmt"], stream["avg_frame_rate"]) == (
        codec, WIDTH, HEIGHT, "yuv420p10le", "60/1"), stream
    print(codec, stream["profile"], stream["pix_fmt"], stream["avg_frame_rate"], movie.stat().st_size, flush=True)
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
    data = movie.read_bytes()
    adb("exec-in", "run-as", PACKAGE, "dd", "of=" + target, "bs=65536", input=data)
    assert adb("shell", "run-as", PACKAGE, "sha256sum", target).split()[0] == hashlib.sha256(data).hexdigest()


with tempfile.TemporaryDirectory() as work:
    raw = Path(work) / "stereo.yuv"
    source(raw)
    for name, args in ENCODERS.items():
        verify(raw, name, *args)

adb("shell", "am", "force-stop", PACKAGE)
adb("logcat", "-c")
print(adb("shell", "am", "start", "-W", "-n", PACKAGE + "/dev.mediamanager.playback.ProjectionActivity",
          "--ez", "eightK", "true"))
deadline = time.monotonic() + 180
try:
    while True:
        log = adb("logcat", "-d", "-s", "MM8K:I", "AndroidRuntime:E")
        if "Finished Android codec inspection" in log or "FATAL EXCEPTION" in log or time.monotonic() >= deadline:
            print(log)
            assert "Finished Android codec inspection" in log and "FATAL EXCEPTION" not in log
            assert all(f"{codec} MediaCodec " in log for codec in ENCODERS)
            break
        time.sleep(1)
finally:
    adb("shell", "am", "force-stop", PACKAGE)
print("All four 8192 x 4096 10-bit streams match. Three frames per stream do not establish sustained 60 fps.")
