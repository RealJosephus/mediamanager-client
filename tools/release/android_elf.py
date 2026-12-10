"""Inspect program headers in the exact ELF bytes distributed for an Android ABI."""
import hashlib
import struct


def inspect_elf(data, abi, name):
    bits, machine, page_size = {"arm64-v8a": (2, 183, 16384), "armeabi-v7a": (1, 40, 4096),
                                "x86_64": (2, 62, 16384)}[abi]
    if data[:6] != b"\x7fELF" + bytes([bits, 1]) or struct.unpack_from("<HH", data, 16) != (3, machine):
        raise ValueError(f"{name} is not a little-endian position-independent {abi} binary")
    if bits == 2:
        phoff, = struct.unpack_from("<Q", data, 32)
        stride, count = struct.unpack_from("<HH", data, 54)
    else:
        phoff, = struct.unpack_from("<I", data, 28)
        stride, count = struct.unpack_from("<HH", data, 42)
    loads, segments, relro, code = [], [], [], hashlib.sha256()
    for i in range(count):
        at = phoff + i * stride
        if bits == 2:
            kind, flags, offset, addr, _, file_size, size, align = struct.unpack_from("<IIQQQQQQ", data, at)
        else:
            kind, offset, addr, _, file_size, size, flags, align = struct.unpack_from("<IIIIIIII", data, at)
        if kind == 1:
            if align < page_size or align & (align - 1) or (addr - offset) % align:
                raise ValueError(f"{name} has an incompatible LOAD segment with alignment {align}")
            if file_size > size or (file_size and offset + file_size > len(data)):
                raise ValueError(f"{name} has an invalid LOAD segment extent")
            loads.append((addr, addr + size, flags, align))
            segments.append({"fileOffset": offset, "virtualAddress": addr, "fileSize": file_size,
                             "memorySize": size, "flags": flags, "alignment": align})
            if flags & 1:
                code.update(memoryview(data)[offset:offset + file_size])
        elif kind == 0x6474E552:
            relro.append((addr, addr + size))
    if not any(s["flags"] & 1 and s["fileSize"] for s in segments):
        raise ValueError(f"{name} contains no executable LOAD segment")
    for start, end in relro:
        if end % page_size and any(a <= start and end < b and flags & 2 for a, b, flags, _ in loads):
            raise ValueError(f"{name} shares the trailing RELRO page with writable data")
    return {"abi": abi, "requiredPageSize": page_size, "loadAlignments": [row[3] for row in loads], "loadSegments": segments, "relro": relro,
            "executableLoadSha256": code.hexdigest()}
