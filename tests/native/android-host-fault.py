"""Identify a crashing x86-64 emulator module without publishing a host dump."""
import getpass
import mmap
import pathlib
import re
import struct
import subprocess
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


def host_faults(pid_file):
    pid = pid_file.read_text().strip()
    if not pid.isdecimal():
        return
    tids = {pid}
    path = pid_file.with_suffix(".tids")
    if path.exists():
        tids.update(thread for thread in path.read_text().split() if thread.isdecimal())
    # Kernel diagnostics often name the faulting render thread instead of
    # the emulator's process leader. Match only this emulator's threads.
    for line in sys.stdin:
        fault = re.search(r"\[(\d+)\].*(?:segfault|general protection fault|invalid opcode).*?\bin ([\w.+-]{1,128})(?:\[|\s|$)", line, re.ASCII)
        if fault and fault[1] in tids:
            print("Host fault in", fault[2])
    # When the kernel delegates to systemd, its journal may hold the first
    # stack frame even if Crashpad did not complete its own report.
    try:
        result = subprocess.run(["sudo", "-n", "journalctl", "--no-pager", "-o", "cat",
                                 "--since=@" + str(int(pid_file.stat().st_mtime)), "COREDUMP_PID=" + pid],
                                capture_output=True, timeout=10)
        match = re.search(rb"(?m)^\s*#0\s+.*?\(([\w.+-]{1,128})\s*\+\s*(0x[0-9a-f]{1,16})\)", result.stdout)
        if match:
            print("Host crash module", match[1].decode() + "+" + match[2].decode())
    except (OSError, subprocess.SubprocessError):
        pass


def report():
    root = pathlib.Path("/tmp") / ("android-" + getpass.getuser())
    pid_file = pathlib.Path(sys.argv[1])
    host_faults(pid_file)
    since = pid_file.stat().st_mtime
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
