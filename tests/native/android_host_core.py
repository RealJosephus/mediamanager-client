"""Report the module and worker category of the Linux emulator started by this job."""
import os
import re
import threading
from pathlib import Path

from linux_core import watch_dump


def emulator_summary(log, cpu):
    """Keep only version numbers and broad CPU capabilities on every run."""
    parts = []
    version = rb"([0-9]{1,3}(?:\.[0-9]{1,4}){2,3})"
    for label, pattern in [
        ("emulator", rb"Android emulator version " + version + rb" \(build_id ([0-9]{1,10})\)"),
        ("Vulkan SwiftShader", rb"Selecting Vulkan device: SwiftShader Device \(Subzero\), Version: " + version + rb"\s"),
        ("GLES SwiftShader", rb"Graphics API Version OpenGL ES [^\n]{1,70} SwiftShader " + version + rb"\)"),
    ]:
        match = re.search(pattern, log)
        if match:
            parts.append(label + " " + "/".join(value.decode("ascii") for value in match.groups()))
    vendor = re.search(rb"^vendor_id\s*:\s*(AuthenticAMD|GenuineIntel)$", cpu, re.M)
    if vendor:
        parts.append("AMD" if vendor[1] == b"AuthenticAMD" else "Intel")
    flags = re.search(rb"^flags\s*:\s*(.*)$", cpu, re.M)
    if flags:
        parts.extend(key for key in ("avx", "avx2", "avx512f") if key.encode("ascii") in flags[1].split())
    return ", ".join(parts) or "unreported"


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
    elif re.fullmatch(rb"Queue<0x(?:[0-9a-f]{1,6}>|[0-9a-f]{7})", name):
        # A Linux comm can contain only the first 15 bytes. Do not retain
        # any part of a queue's address, including a truncated prefix.
        worker = "queue-style worker"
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
        with (Path(os.environ["RUNNER_TEMP"]) / "emulator.log").open("rb") as log:
            summary = emulator_summary(log.read(256 * 1024), Path("/proc/cpuinfo").read_bytes())
        print("Phone emulator environment:", summary, flush=True)
    except (KeyError, OSError):
        pass

    try:
        pid = (Path(os.environ["RUNNER_TEMP"]) / "phone-emulator.pid").read_text().strip()
        if pid.isdecimal():
            executable = (Path("/proc") / pid / "exe").resolve(strict=True)
            if executable.name.startswith("qemu-system-"):
                return watch_dump(pid, executable, report, crash_worker)
    except (KeyError, OSError, ValueError):
        pass
    return threading.Event()
