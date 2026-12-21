"""Identify a crashing x86-64 emulator module without publishing a host dump."""
import getpass
import mmap
import pathlib
import re
import struct
import sys


def identify(data):
    # Crashpad writes the Breakpad MINIDUMP layout. On Linux the exception
    # address can be the bad memory reference, so read the instruction pointer
    # from the saved CPU context. Never print the address or the module path.
    if data[:4] != b"MDMP":
        return
    count, directory = struct.unpack_from("<II", data, 8)
    if count > 1024:
        return
    streams = {}
    for i in range(count):
        kind, size, offset = struct.unpack_from("<III", data, directory + i * 12)
        if offset + size <= len(data):
            streams[kind] = (offset, size)
    exception, length = streams.get(6, (0, 0))
    modules, table = streams.get(4, (0, 0))
    if length < 168 or table < 4:
        return
    size, context = struct.unpack_from("<II", data, exception + 160)
    if size < 256 or not struct.unpack_from("<I", data, context + 48)[0] & 0x100000:
        return
    ip, = struct.unpack_from("<Q", data, context + 248)
    count, = struct.unpack_from("<I", data, modules)
    for i in range(min(count, (table - 4) // 108, 16384)):
        base, size, name = struct.unpack_from("<QI8xI", data, modules + 4 + i * 108)
        if base <= ip < base + size:
            length, = struct.unpack_from("<I", data, name)
            if length > 8192 or name + 4 + length > len(data):
                return
            module = data[name + 4:name + 4 + length].decode("utf-16-le").split("/")[-1]
            if re.fullmatch(r"[a-zA-Z0-9._+-]{1,128}", module):
                return f"{module}+0x{ip - base:x}"


def report():
    root = pathlib.Path("/tmp") / ("android-" + getpass.getuser())
    since = pathlib.Path(sys.argv[1]).stat().st_mtime
    found = False
    for dump in root.glob("emu-crash-*.db/**/*.dmp"):
        try:
            if dump.is_symlink() or dump.stat().st_mtime < since:
                continue
            found = True
            with dump.open("rb") as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as data:
                module = identify(data)
                print("Emulator crash module", module or "unavailable")
        except (OSError, ValueError, struct.error):
            print("Emulator report unreadable")
    if not found:
        print("No emulator crash dump recorded")


if __name__ == "__main__":
    report()
