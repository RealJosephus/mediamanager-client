"""Produce the full-size 10-bit stereo clips used by the library and Android decoder tests."""
from array import array
import json
from pathlib import Path
import subprocess
import sys
import tempfile


WIDTH, HEIGHT = 8192, 4096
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
    # Limited-range BT.709 eye markers for the actual libmpv output surface.
    markers = [((250, 409, 960), (127, 960, 471)),   # red, blue
               ((313, 857, 919), (754, 615, 64)),    # magenta, cyan
               ((877, 64, 553), (691, 167, 105))]    # yellow, green
    with path.open("wb") as stream:
        for frame in range(3):
            for plane in range(3):
                w, h = (WIDTH, HEIGHT) if not plane else (WIDTH // 2, HEIGHT // 2)
                for band in range(16):
                    # Ramps in opposite directions, unequal chroma and a moving seam.
                    left = array("H", (64 + (x // 5 + 37 * band + frame * 131 + plane * 227) % 876
                                       for x in range(w // 2)))
                    right = array("H", (940 - v + plane * 19 for v in reversed(left)))
                    if band in (7, 8):
                        for eye, row in enumerate((left, right)):
                            row[3 * w // 16:5 * w // 16] = array("H", [markers[frame][eye][plane]]) * (w // 8)
                    stream.write((left + right).tobytes() * (h // 16))
    assert path.stat().st_size == 3 * WIDTH * HEIGHT * 3


def encode(path, codec, movie):
    decoder, encoder = ENCODERS[codec]
    subprocess.run(["ffmpeg", "-v", "error", "-f", "rawvideo", "-pixel_format", "yuv420p10le",
                    "-video_size", f"{WIDTH}x{HEIGHT}", "-framerate", "60", "-i", path, "-threads", "2",
                    "-c:v", *encoder.split(), "-pix_fmt", "+yuv420p10le", "-video_track_timescale", "60000",
                    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", movie],
                   check=True, timeout=180)
    stream = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_streams", "-of", "json", movie]))["streams"][0]
    assert (stream["codec_name"], stream["width"], stream["height"], stream["pix_fmt"], stream["avg_frame_rate"]) == (
        codec, WIDTH, HEIGHT, "yuv420p10le", "60/1"), stream
    print(codec, stream["profile"], stream["pix_fmt"], stream["avg_frame_rate"], movie.stat().st_size, flush=True)
    return decoder


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as work:
        raw = Path(work) / "stereo.yuv"
        source(raw)
        for name, output in zip(ENCODERS, sys.argv[1:], strict=True):
            encode(raw, name, Path(output))
