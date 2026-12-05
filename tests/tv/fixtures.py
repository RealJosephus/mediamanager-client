import struct
import sys
import zlib
from pathlib import Path


def color(index):
    return (35 + (index * 17) % 181, 35 + (index * 29) % 181, 35 + (index * 47) % 181)


def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


if __name__ == "__main__":
    directory = Path(sys.argv[1])
    directory.mkdir(parents=True, exist_ok=True)
    for index in range(1, 257):
        scanline = bytes([0]) + bytes(color(index)) * 160
        image = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 160, 90, 8, 2, 0, 0, 0))
        image += chunk(b"IDAT", zlib.compress(scanline * 90)) + chunk(b"IEND", b"")
        (directory / f"Photo {index:03d}.png").write_bytes(image)
