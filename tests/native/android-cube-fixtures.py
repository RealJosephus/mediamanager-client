"""Encode cubemap atlases with v360 and verify the source directions after decoding."""

import hashlib
import subprocess
import sys
from pathlib import Path


width, height = 384, 256
out = Path(sys.argv[1])
patches = [
    (192, 128, "red", (255, 0, 0)),
    (96, 128, "blue", (0, 0, 255)),
    (288, 128, "lime", (0, 255, 0)),
    (10, 128, "yellow", (255, 255, 0)),
    (374, 128, "yellow", (255, 255, 0)),
    (224, 43, "cyan", (0, 255, 255)),
    (154, 210, "white", (255, 255, 255)),
    (221, 104, "orange", (255, 165, 0)),
]
picture = [f"color=black:s={width}x{height}:r=12:d=4"]
for x, y, color, _ in patches:
    picture.append(f"drawbox={x - 6}:{y - 6}:12:12:{color}:t=fill")
picture.append("drawbox=186:122:12:12:magenta:t=fill:enable='gte(t,2)'")

def check_eye(path, decode, when, right, crop):
    frame = subprocess.check_output(["ffmpeg", "-v", "error", "-ss", str(when), "-i", str(path),
                                    "-vf", f"{crop}v360=input={decode}:output=equirect:w={width}:h={height}",
                                    "-frames:v", "1", "-threads", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])
    for x, y, _, expected in patches:
        if x == 192:
            if right:
                expected = (255, 255, 255) if when > 2 else (0, 255, 255)
            elif when > 2:
                expected = (255, 0, 255)
        if right:
            x = width - 1 - x
        offset = 3 * (y * width + x)
        pixel = tuple(frame[offset:offset + 3])
        assert len(pixel) == 3 and max(abs(a - b) for a, b in zip(pixel, expected)) <= 25, (path, when, right, x, y, pixel, expected)


for name, encode, decode, atlas_width, atlas_height, stereo in [
    ("cube", "c3x2:out_forder=rludfb:out_frot=002200:fout_pad=8", "c3x2:in_forder=rludfb:in_frot=002200:fin_pad=8", width, height, False),
    ("strip", "c1x6", "c1x6", 128, 768, False),
    ("strip-sbs", "c1x6", "c1x6", 128, 766, True),
    ("eac", "eac", "eac", width, height, False),
]:
    path = out / f"{name}-sphere.mp4"
    project = f"v360=input=equirect:output={encode}:w={atlas_width}:h={atlas_height}"
    filters = ["-vf", project]
    if stereo:
        # Mirror only the right eye and give its front direction a different color on both sides of the seek.
        right_eye = "hflip,drawbox=186:122:12:12:cyan:t=fill,drawbox=186:122:12:12:white:t=fill:enable='gte(t,2)'"
        filters = ["-filter_complex", f"[0:v]split[l][r];[l]{project}[left];[r]{right_eye},{project}[right];[left][right]hstack"]
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", ",".join(picture),
                    *filters, "-threads", "1",
                    "-c:v", "libx264", "-preset", "ultrafast", "-g", "12", "-bf", "0", "-y", str(path)], check=True)
    for when in (0.5, 2.5):
        check_eye(path, decode, when, False, "crop=iw/2:ih:0:0," if stereo else "")
        if stereo:
            check_eye(path, decode, when, True, "crop=iw/2:ih:iw/2:0,")
    print(name, hashlib.sha256(path.read_bytes()).hexdigest(), flush=True)
