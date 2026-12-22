"""Report the module and worker category of the Linux emulator started by this job."""
import os
import re
import threading
from pathlib import Path

from linux_core import watch_dump


def crash_worker(task):
    # JIT code need not have a file-backed mapping. Report the thread naming
    # convention separately from loaded graphics libraries, never a raw comm.
    try:
        name = (task / "comm").read_bytes().rstrip(b"\n")
        mappings = (task / "maps").read_bytes().splitlines()
    except OSError:
        return "worker unavailable"
    if re.fullmatch(rb"Thread<[0-9]{2,}>", name):
        worker = "Marl-style worker"
    elif re.fullmatch(rb"CPU [0-9]+/KVM", name):
        worker = "KVM vCPU"
    elif re.fullmatch(rb"CPU [0-9]+/TCG", name):
        worker = "TCG vCPU"
    elif name.startswith(b"qemu-system-"):
        worker = "QEMU worker"
    else:
        worker = "unclassified worker"
    if any(line.endswith(b"/libvk_swiftshader.so") for line in mappings):
        worker += ", SwiftShader mapped"
    return worker


def watch_emulator(output):
    def report(evidence):
        print("Emulator fault in", evidence, flush=True)
        (output / "host-fault.txt").write_text(evidence + "\n", encoding="ascii")

    try:
        pid = (Path(os.environ["RUNNER_TEMP"]) / "phone-emulator.pid").read_text().strip()
        if pid.isdecimal():
            executable = (Path("/proc") / pid / "exe").resolve(strict=True)
            if executable.name.startswith("qemu-system-"):
                return watch_dump(pid, executable, report, crash_worker)
    except (KeyError, OSError, ValueError):
        pass
    return threading.Event()
