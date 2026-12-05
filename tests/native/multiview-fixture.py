"""Author and independently decode a two-view HEVC movie with a frame marker in each eye."""
import hashlib
import json
import re
import struct
import subprocess
import sys
from pathlib import Path

encoder, ffmpeg_bin, output = (Path(arg).resolve() for arg in sys.argv[1:])
output.mkdir(parents=True, exist_ok=True)
width, height, rate, count = 128, 72, 8, 32
colors = (((81, 90, 240), (106, 202, 222)), ((41, 240, 110), (170, 166, 16)))


def marker(eye, frame):
    return 32 + 5 * (frame if eye == 0 else count - 1 - frame)


def source_frame(eye, frame):
    y, u, v = colors[eye][int(frame >= count // 2)]
    luma = bytearray([y]) * (width * height)
    for row in range(16):
        luma[row * width:row * width + 16] = bytes([marker(eye, frame)]) * 16
    return luma + bytes([u]) * (width * height // 4) + bytes([v]) * (width * height // 4)


def run(*args):
    return subprocess.check_output(args, cwd=output)


for eye, name in enumerate(("left.yuv", "right.yuv")):
    (output / name).write_bytes(b"".join(source_frame(eye, frame) for frame in range(count)))
(output / "views.cfg").write_text("--num-views 2\n--format 0\n--input left.yuv\n--input right.yuv\n")
run(encoder, "--multiview-config", "views.cfg", "--input-res", f"{width}x{height}", "--fps", str(rate),
    "--frames", str(count), "--preset", "ultrafast", "--qp", "8", "--bframes", "0", "--keyint", str(rate),
    "--min-keyint", str(rate), "--no-scenecut", "--no-open-gop", "--frame-threads", "1", "--pools", "none",
    "--no-info", "--repeat-headers", "--output", "encoder.hevc")
# x265 repeats the same prefix headers between the two IDR slices. A raw HEVC
# demuxer treats a new prefix after a slice as the start of the next access unit.
# Keep one copy per picture, then mux its two views at the same timestamp.
prefix, base_prefix, units = [], None, []
pairs = 0
for nal in re.split(b"\x00\x00(?:\x00)?\x01", (output / "encoder.hevc").read_bytes()):
    if not nal:
        continue
    kind, layer = (nal[0] >> 1) & 63, ((nal[0] & 1) << 5) | (nal[1] >> 3)
    if kind >= 32:
        prefix.append(nal)
    elif layer == 0:
        assert base_prefix is None
        base_prefix = prefix
        units.extend(prefix)
        units.append(nal)
        prefix = []
    else:
        assert layer == 1 and base_prefix is not None and (not prefix or prefix == base_prefix)
        units.append(nal)
        pairs += 1
        prefix, base_prefix = [], None
assert pairs == count and base_prefix is None and not prefix
(output / "spatial.hevc").write_bytes(b"".join(b"\x00\x00\x00\x01" + nal for nal in units))
ffmpeg = ffmpeg_bin / "ffmpeg"
run(ffmpeg, "-y", "-v", "error", "-f", "hevc", "-framerate", str(rate), "-i", "spatial.hevc", "-map", "0:v:0",
    "-c", "copy", "-tag:v", "hvc1", "-disposition:v:0", "+multilayer", "-fflags", "+bitexact", "plain.mov")


def box(name, payload):
    return struct.pack(">I4s", 8 + len(payload), name) + payload


def write_spatial_container():
    # The media precedes moov, so extending the final sample description preserves chunk offsets.
    data = bytearray((output / "plain.mov").read_bytes())
    parents = []
    start, end = 0, len(data)
    for kind in (b"moov", b"trak", b"mdia", b"minf", b"stbl", b"stsd", b"hvc1"):
        while start + 8 <= end:
            size, name = struct.unpack_from(">I4s", data, start)
            assert 8 <= size <= end - start
            if name == kind:
                break
            start += size
        else:
            raise ValueError(f"Missing MOV box {kind!r}")
        if kind == b"moov":
            assert start + size == len(data) and b"mdat" in data[:start]
        parents.append((start, size))
        end = start + size
        start += 16 if kind == b"stsd" else 8
    assert b"hvcC" in data[start:end] and b"lhvC" in data[start:end], "Both HEVC configuration records are required"
    if b"vexu" in data[start:end]:
        (output / "spatial.mov").write_bytes(data)
        return
    extension = box(b"vexu", box(b"eyes", box(b"stri", bytes(4) + b"\x03")))
    for offset, size in parents:
        struct.pack_into(">I", data, offset, size + len(extension))
    data[end:end] = extension
    (output / "spatial.mov").write_bytes(data)


write_spatial_container()
movie = output / "spatial.mov"
probe = json.loads(run(ffmpeg_bin / "ffprobe", "-v", "error", "-show_streams", "-show_packets",
                       "-select_streams", "v:0", "-of", "json", movie))
stream, = probe["streams"]
assert stream["codec_name"] == "hevc" and stream["codec_tag_string"] == "hvc1", stream
assert (stream["width"], stream["height"]) == (width, height)
assert stream["disposition"]["multilayer"] == 1, stream
assert any(data["side_data_type"] == "Stereo 3D" and data.get("view") == "packed"
           for data in stream.get("side_data_list", [])), stream
assert [float(packet["pts_time"]) for packet in probe["packets"]] == [i / rate for i in range(count)]
frame_bytes = width * height * 3 // 2
for eye in range(2):
    for first_frame in (0, 20):
        raw = run(ffmpeg, "-v", "error", "-ss", str(first_frame / rate), "-i", movie,
                  "-map", f"0:v:0:vidx:{eye}", "-fps_mode", "passthrough", "-pix_fmt", "yuv420p",
                  "-f", "rawvideo", "-")
        assert len(raw) == frame_bytes * (count - first_frame), (eye, first_frame, len(raw))
        for index in range(first_frame, count):
            start = (index - first_frame) * frame_bytes
            center = width * height // 2 + width // 2
            chroma = width * (height // 4) // 2 + width // 4
            measured = [raw[start + offset] for offset in (center, width * height + chroma,
                        width * height * 5 // 4 + chroma, 8 * width + 8)]
            expected = [*colors[eye][int(index >= count // 2)], marker(eye, index)]
            assert all(abs(a - b) <= 3 for a, b in zip(measured, expected)), (eye, index, measured, expected)
        print(f"View {eye}: verified {count - first_frame} distinct frames starting at {first_frame / rate:.3f} s")
print("MV-HEVC spatial movie", movie.stat().st_size, hashlib.sha256(movie.read_bytes()).hexdigest())
