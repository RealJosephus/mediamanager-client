import hashlib
import json
import struct
import subprocess
import sys
from pathlib import Path

prefix, directory = map(Path, sys.argv[1:])
directory.mkdir(parents=True, exist_ok=True)


def encode(*args):
    subprocess.run([prefix / "ffmpeg", "-y", "-v", "error", *args], check=True)


right = directory / "right-first.mkv"
top = directory / "top-first.mp4"
encode("-f", "lavfi", "-i", "color=c=lime:s=128x72:r=8:d=2", "-an", "-c:v", "libx264", "-threads", "1",
       "-metadata:s:v:0", "stereo_mode=right_left", "-fflags", "+bitexact", right)
encode("-f", "lavfi", "-i", "color=c=lime:s=128x72:r=8:d=2", "-an", "-c:v", "libx264", "-threads", "1",
       "-fflags", "+bitexact", top)
data = bytearray(top.read_bytes())


def child(kind, start, end):
    while start + 8 <= end:
        size, name = struct.unpack_from(">I4s", data, start)
        assert 8 <= size <= end - start
        if name == kind:
            return start, start + size
        start += size
    raise ValueError(f"Missing fixture box {kind!r}")


# The final moov follows all media offsets, so adding a visual sample entry child only changes its ancestors' sizes.
start, end = 0, len(data)
parents = []
for kind in (b"moov", b"trak", b"mdia", b"minf", b"stbl", b"stsd", b"avc1"):
    start, end = child(kind, start, end)
    if kind == b"moov":
        assert child(b"mdat", 0, len(data))[1] <= start and end == len(data)
    parents.append((start, end - start))
    start += 16 if kind == b"stsd" else 86 if kind == b"avc1" else 8
_, insert = child(b"avcC", start, end)


def box(name, payload):
    return struct.pack(">I4s", 8 + len(payload), name) + payload


def visual_file(path, extra):
    result = bytearray(data)
    for offset, size in parents:
        struct.pack_into(">I", result, offset, size + len(extra))
    result[insert:insert] = extra
    path.write_bytes(result)


visual_file(top, box(b"st3d", struct.pack(">IB", 0, 1)))
for movie, mode, inverted in ((right, "side by side", 1), (top, "top and bottom", 0)):
    probe = subprocess.check_output([prefix / "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                                     "stream_side_data=side_data_type,type,inverted", "-of", "json", movie])
    stereo = next(item for item in json.loads(probe)["streams"][0]["side_data_list"] if item["side_data_type"] == "Stereo 3D")
    assert (stereo["type"], stereo["inverted"]) == (mode, inverted), stereo
    print(movie.name, stereo, hashlib.sha256(movie.read_bytes()).hexdigest())

header = box(b"svhd", bytes(4) + b"MediaManager test\0")
angles = box(b"prhd", struct.pack(">Iiii", 0, 30 * 65536, -15 * 65536, 45 * 65536))
for name, crop in (("sphere", 0), ("half", 0x40000000), ("partial", 0x10000000)):
    bounds = box(b"equi", struct.pack(">IIIII", 0, 0, 0, crop, crop))
    movie = directory / (name + ".mp4")
    visual_file(movie, box(b"sv3d", header + box(b"proj", angles + bounds)))
    encode("-i", movie, "-map", "0:v:0", "-c", "copy", "-fflags", "+bitexact", directory / (name + ".mkv"))
for name, projection in (("apple-half", b"hequ"), ("apple-fisheye", b"fish")):
    visual_file(directory / (name + ".mp4"), box(b"vexu", box(b"proj", box(b"prji", bytes(4) + projection))))
cube = directory / "cube.mp4"
visual_file(cube, box(b"sv3d", header + box(b"proj", angles + box(b"cbmp", struct.pack(">III", 0, 0, 4)))))
encode("-i", cube, "-map", "0:v:0", "-c", "copy", "-fflags", "+bitexact", directory / "cube.mkv")
cube_data = (directory / "cube.mkv").read_bytes()
private = bytes.fromhex("76728c") + struct.pack(">III", 0, 0, 4)
assert cube_data.count(private) == 1
(directory / "cube-unknown.mkv").write_bytes(cube_data.replace(private, bytes.fromhex("76728c") + struct.pack(">III", 0, 3, 4)))
for filename in ("sphere.mp4", "sphere.mkv", "half.mp4", "half.mkv", "partial.mp4", "partial.mkv", "apple-half.mp4", "apple-fisheye.mp4",
                 "cube.mp4", "cube.mkv"):
    movie = directory / filename
    probe = subprocess.check_output([prefix / "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_streams", "-of", "json", movie])
    spherical = next(item for item in json.loads(probe)["streams"][0]["side_data_list"] if item["side_data_type"] == "Spherical Mapping")
    if filename.startswith("cube."):
        assert spherical["projection"] == "cubemap" and spherical["padding"] == 4, spherical
    assert spherical["projection"] and (filename.startswith("apple-") or
                                        [spherical[name] for name in ("yaw", "pitch", "roll")] == [30, -15, 45]), spherical
    print(movie.name, spherical, hashlib.sha256(movie.read_bytes()).hexdigest())
