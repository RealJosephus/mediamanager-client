"""Identify the executable reporting a Linux core dump without reading or retaining the dump."""
import re
import threading
from pathlib import Path


def crash_module(task):
    # proc_pid_stat(5) fields 9 and 30. Only the thread initiating the dump
    # has PF_DUMPCORE. Its comm is allowed to contain spaces and parentheses.
    stat = (task / "stat").read_bytes().rsplit(b") ", 1)[-1].split()
    if len(stat) < 28 or not int(stat[6]) & 0x200:
        return None
    pc = int(stat[27])
    if not pc:
        return "unavailable"
    for line in (task / "maps").read_bytes().splitlines():
        fields = line.split(maxsplit=5)
        if len(fields) < 5 or b"x" not in fields[1]:
            continue
        start, end = (int(value, 16) for value in fields[0].split(b"-"))
        if not start <= pc < end:
            continue
        if len(fields) < 6 or not fields[5].startswith(b"/"):
            return "anonymous executable mapping"
        name = fields[5].split(b"/")[-1]
        if not re.fullmatch(rb"(?:mediamanager-desktop|qemu-system-[a-zA-Z0-9._+-]+|[a-zA-Z0-9._+-]+\.so(?:\.[0-9]+)*)", name):
            return "other executable mapping"
        # This is an offset in the published binary, never a process address.
        return f"{name.decode('ascii')}+0x{pc - start + int(fields[2], 16):x}"
    return "unmapped"


def fault_evidence(process, classify=None):
    status = (process / "status").read_bytes()
    if not re.search(rb"^CoreDumping:\s+1$", status, re.M):
        return None
    for task in (process / "task").iterdir():
        try:
            module = crash_module(task)
        except (OSError, ValueError):
            continue
        if module:
            return f"{module} ({classify(task)})" if classify else module
    return None


def watch_dump(pid, executable, report, classify=None):
    stopped = threading.Event()

    def watch():
        process = Path("/proc") / str(pid)
        try:
            # Only inspect the fixture's own process while the launched image
            # is still present. Never collect stack contents or raw registers.
            if (process / "exe").resolve(strict=True) != executable:
                return
            while not stopped.wait(0.1):
                evidence = fault_evidence(process, classify)
                if evidence:
                    report(evidence)
                    return
        except (OSError, ValueError):
            return

    threading.Thread(target=watch, daemon=True).start()
    return stopped
