import hashlib
import json
import math
import struct
import subprocess
import sys
from pathlib import Path


def signal(luminance, transfer, scene_gain):
    if transfer == "smpte2084":
        power = (luminance / 10000) ** (2610 / 16384)
        return ((3424 / 4096 + 2413 / 128 * power) / (1 + 2392 / 128 * power)) ** (2523 / 32)
    scene = luminance / scene_gain if scene_gain else 0
    a = 0.17883277
    b = 1 - 4 * a
    c = 0.5 - a * math.log(4 * a)
    return math.sqrt(3 * scene) if scene <= 1 / 12 else a * math.log(12 * scene - b) + c


def yuv_codes(rgb709, transfer):
    # BT.2087 M2 converts linear display components before applying the BT.2100 transfer.
    matrix = ((0.6274, 0.3293, 0.0433), (0.0691, 0.9195, 0.0114), (0.0164, 0.0880, 0.8956))
    rgb2020 = [sum(a * b for a, b in zip(row, rgb709)) for row in matrix]
    weights = (0.2627, 0.6780, 0.0593)
    luminance = sum(a * b for a, b in zip(weights, rgb2020))
    # Invert the HLG reference OOTF at 1000 cd/m² using the scene luminance for all three components.
    gain = 1000 * (luminance / 1000) ** (0.2 / 1.2)
    encoded = [signal(value, transfer, gain) for value in rgb2020]
    y = sum(a * b for a, b in zip(weights, encoded))
    return (round(64 + 876 * y), round(512 + 448 * (encoded[2] - y) / (1 - weights[2])),
            round(512 + 448 * (encoded[0] - y) / (1 - weights[0])))


destination = Path(sys.argv[1])
size = 160
for name, transfer in [("pq", "smpte2084"), ("hlg", "arib-std-b67")]:
    grays = [yuv_codes((n, n, n), transfer) for n in (0, 10, 100, 1000)]
    assert [code[0] for code in grays] == ([64, 327, 509, 723] if name == "pq" else [64, 287, 616, 940])
    assert all(cb == cr == 512 for _, cb, cr in grays)
    colors = [yuv_codes(rgb, transfer) for rgb in [(10, 0, 0), (0, 10, 0), (0, 0, 10), (10, 10, 0)]]
    frames = bytearray()
    for chromatic, order in [(False, grays), (False, grays[::-1]), (True, colors), (True, colors[::-1])]:
        frame = bytearray()
        for plane, width in enumerate((size, size // 2, size // 2)):
            row = b"".join(struct.pack("<H", patch[plane]) * (width // 4) for patch in order)
            # Measure the 10-nit neutral in the same scene as the colors under adaptive peak detection.
            if chromatic:
                neutral_band = struct.pack("<H", grays[1][plane]) * (width * (width // 4))
                frame.extend(neutral_band + row * (width // 2) + neutral_band)
            else:
                frame.extend(row * width)
        frames.extend(frame * 8)
    path = destination / f"headset-{name}.mp4"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "rawvideo", "-pixel_format", "yuv420p10le",
                    "-s", f"{size}x{size}", "-framerate", "4", "-i", "pipe:0", "-an", "-threads", "1",
                    "-c:v", "libx265", "-profile:v", "main10", "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1",
                    "-color_range", "tv", "-colorspace", "bt2020nc", "-color_primaries", "bt2020", "-color_trc", transfer,
                    "-x265-params", f"pools=1:frame-threads=1:log-level=error:keyint=4:bframes=0:lossless=1:colorprim=bt2020:transfer={transfer}:colormatrix=bt2020nc:"
                    "master-display=G(8500,39850)B(6550,2300)R(35400,14600)WP(15635,16450)L(10000000,1):max-cll=1000,400",
                    "-fflags", "+bitexact", "-map_metadata", "-1", "-y", str(path)], input=frames, check=True)
    info = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_streams", "-of", "json", str(path)]))["streams"][0]
    assert (info["color_transfer"], info["color_primaries"], info["pix_fmt"]) == (transfer, "bt2020", "yuv420p10le"), info
    decoded = subprocess.check_output(["ffmpeg", "-v", "error", "-i", str(path), "-pix_fmt", "yuv420p10le", "-f", "rawvideo", "-"])
    assert decoded == frames
    print(path.name, grays, colors, hashlib.sha256(path.read_bytes()).hexdigest(), flush=True)
