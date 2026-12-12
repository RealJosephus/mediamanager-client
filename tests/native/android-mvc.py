"""Generate a seekable Stereo High AVC movie with two independently authored MVC views."""
from pathlib import Path
import struct
import sys


def ue(value):
    bits = f"{value + 1:b}"
    return "0" * (len(bits) - 1) + bits


def align(bits):
    bits = bits.ljust((len(bits) + 7) // 8 * 8, "0")
    return int(bits, 2).to_bytes(len(bits) // 8, "big")


def nal(kind, bits, payload=b""):
    rbsp = align(bits) + payload + b"\x80" if payload else align(bits + "1")
    out = bytearray([0x60 | kind])
    for byte in rbsp:
        if byte < 4 and out[-2:] == b"\x00\x00":
            out.append(3)
        out.append(byte)
    return bytes(out)


def sps(view):
    # 8x5 macroblocks, progressive 4:2:0, crop the last eight lines, four frames per second.
    bits = ("10000000" if view else "01000010") + "0000000000101001" + ue(view)
    if view:
        bits += ue(1) + ue(0) * 2 + "00"
    bits += ue(0) * 3 + ue(2) + "0" + ue(7) + ue(4) + "111" + ue(0) * 3 + ue(4)
    bits += "100001" + f"{1:032b}{8:032b}" + "100011" + ue(0) * 2 + ue(16) * 2 + ue(0) + ue(4)
    if view:
        # Two view IDs, anchor and non-anchor lists, one level and one operating point.
        bits += "1" + ue(1) + ue(0) + ue(1) + ue(0) * 5 + f"{41:08b}" + ue(0)
        bits += "000" + ue(1) + ue(0) + ue(1) * 2 + "00"
    return nal(15 if view else 7, bits)


def pps(view):
    return nal(8, ue(view) * 2 + "00" + ue(0) * 3 + "000" + ue(0) * 3 + "000")


def picture(view, frame, color):
    # The second picture uses a coded slice extension (NAL 20), never a second AVC track.
    bits = f"{0x45:024b}" if view else ""
    bits += ue(0) + ue(2) + ue(view) + "0000" + ue(frame & 1) + "000000" + ue(0)
    y, cb, cr = color
    pcm = bytes([y]) * 256 + bytes([cb]) * 64 + bytes([cr]) * 64
    # Identify every view and instant, even within a run of identical center colors.
    marker = bytes([24 + 6 * view + 12 * frame]) * 256 + bytes([128]) * 128
    return nal(20 if view else 5, bits + ue(25), marker + (align(ue(25)) + pcm) * 39)


def units(i):
    left, right = ((81, 90, 240), (41, 240, 110)) if i < 8 else ((106, 202, 222), (170, 166, 16))
    return [sps(0), pps(0), sps(1), pps(1), nal(14, f"{5:024b}"), picture(0, i, left), picture(1, i, right)]


def sample(i):
    return b"".join(struct.pack(">I", len(unit)) + unit for unit in units(i))


def number(n):
    return n.to_bytes(max(1, (n.bit_length() + 7) // 8), "big")


def element(tag, value):
    data = number(value) if isinstance(value, int) else value
    width = max(1, ((len(data) + 1).bit_length() + 6) // 7)
    return number(tag) + (len(data) | (1 << (7 * width))).to_bytes(width, "big") + data


def movie():
    header = element(0x1A45DFA3, element(0x4282, b"matroska") + element(0x4287, 4) + element(0x4285, 2))
    info = element(0x1549A966, element(0x2AD7B1, 1000000) + element(0x4489, struct.pack(">d", 4000))
                   + element(0x4D80, b"MVC test") + element(0x5741, b"MVC test"))
    avcc = b"\x01" + sps(0)[1:4] + b"\xff\xe1" + struct.pack(">H", len(sps(0))) + sps(0)
    avcc += b"\x01" + struct.pack(">H", len(pps(0))) + pps(0)
    track = element(0xD7, 1) + element(0x73C5, 1) + element(0x83, 1) + element(0x86, b"V_MPEG4/ISO/AVC")
    track += element(0x63A2, avcc) + element(0x23E383, 250000000) + element(0xE0, element(0xB0, 128) + element(0xBA, 72))
    segment = bytearray(info + element(0x1654AE6B, element(0xAE, track)))
    cues = bytearray()
    for i in range(16):
        stamp = 250 * i
        position = element(0xF7, 1) + element(0xF1, len(segment))
        cues += element(0xBB, element(0xB3, stamp) + element(0xB7, position))
        segment += element(0x1F43B675, element(0xE7, stamp) + element(0xA3, b"\x81\x00\x00\x80" + sample(i)))
    return header + element(0x18538067, segment + element(0x1C53BB6B, cues))


def section(table, data):
    body = struct.pack(">BH", table, 0xB000 | (9 + len(data))) + bytes.fromhex("0001c10000") + data
    crc = 0xFFFFFFFF
    for byte in body:
        crc ^= byte << 24
        for _ in range(8):
            crc = ((crc << 1) & 0xFFFFFFFF) ^ (0x04C11DB7 if crc & 0x80000000 else 0)
    return b"\x00" + body + struct.pack(">I", crc)


def transport(reorder=False):
    output = bytearray()
    counters = {}

    def write(pid, payload, pcr=None):
        start = 0x4000
        while payload:
            adapt = b""
            if start and pcr is not None:
                adapt = b"\x50" + ((pcr << 15) | 0x7E00).to_bytes(6, "big")
            length = min(len(payload), 183 - len(adapt) if adapt else 184)
            if length < 184:
                size = 183 - length
                adapt = bytes([size]) + (adapt or b"\0")[:size].ljust(size, b"\xff")
            count = counters.get(pid, 0)
            flags = (0x30 if adapt else 0x10) | count
            arrival = (len(output) // 192 * 3600) & 0x3FFFFFFF
            output.extend(struct.pack(">IBHB", arrival, 0x47, start | pid, flags) + adapt + payload[:length])
            assert len(output) % 192 == 0
            payload = payload[length:]
            counters[pid] = (count + 1) & 15
            start = 0

    # HDMV registration, AVC on 0x1011 and the MVC sub-bitstream on 0x1012.
    # Alternate the order of the extents to exercise lookahead in both directions.
    for group in range(4):
        write(0, section(0, bytes.fromhex("0001e100")))
        write(0x100, section(2, bytes.fromhex("f011f006050448444d56 1bf011f000 20f012f000")))
        for view in ((0, 1) if group % 2 else (1, 0)):
            # One later eye already complete, then several later eyes complete
            # before the base queue's first timestamp even begins to arrive.
            order = (0, 2, 1, 3) if group < 2 else (3, 2, 1, 0)
            for offset in (order if view and reorder else (0, 1, 2, 3)):
                i = group * 4 + offset
                video = units(i)
                nals = video[2:4] + video[6:] if view else [b"\x09\x10"] + video[:2] + video[4:6]
                data = b"".join(b"\0\0\0\1" + unit for unit in nals)
                pts = 90000 + 22500 * i
                stamp = struct.pack(">BHH", 0x21 | (pts >> 30) << 1, (pts >> 14 & 0xFFFE) | 1, (pts << 1 & 0xFFFE) | 1)
                pes = b"\0\0\1\xe0" + struct.pack(">H", len(data) + 8) + b"\x80\x80\x05" + stamp
                write(0x1011 + view, pes + data, None if view else pts - 45000)
    return output


Path(sys.argv[1]).write_bytes(movie())
Path(sys.argv[2]).write_bytes(transport())
if len(sys.argv) > 3:
    Path(sys.argv[3]).write_bytes(transport(reorder=True))
