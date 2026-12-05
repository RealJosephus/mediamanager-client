import struct
import sys
from pathlib import Path

# Independent 10-bit limited-range BT.2100 codes for neutral, red, green and blue.
vectors = {
    "pq": [(509, 512, 512), (398, 411, 845), (467, 165, 415), (316, 737, 318)],
    "hlg": [(541, 512, 512), (316, 497, 787), (441, 194, 390), (205, 757, 396)],
}
for curve, colors in vectors.items():
    frame = bytearray()
    for channel, size in enumerate([64, 32, 32]):
        row = b"".join(struct.pack("<H", color[channel]) * (size // 4) for color in colors)
        frame.extend(row * size)
    (Path(sys.argv[1]) / (curve + ".yuv")).write_bytes(frame * 16)
