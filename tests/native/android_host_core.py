"""Report the module and worker category of the Linux emulator started by this job."""
import os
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
        if not re.fullmatch(rb"(?:qemu-system-[a-zA-Z0-9._+-]+|[a-zA-Z0-9._+-]+\.so(?:\.[0-9]+)*)", name):
            return "other executable mapping"
        # This is an offset in the published binary, never a process address.
        return f"{name.decode('ascii')}+0x{pc - start + int(fields[2], 16):x}"
    return "unmapped"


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
    stopped = threading.Event()

    def watch():
        try:
            pid = (Path(os.environ["RUNNER_TEMP"]) / "phone-emulator.pid").read_text().strip()
            if not pid.isdecimal():
                return
            process = Path("/proc") / pid
            if not Path(os.readlink(process / "exe")).name.startswith("qemu-system-"):
                return
            # The guest disconnects before adb times out. During a Linux dump
            # the faulting thread is still present even without a Crashpad file.
            while not stopped.wait(0.1):
                status = (process / "status").read_bytes()
                if not re.search(rb"^CoreDumping:\s+1$", status, re.M):
                    continue
                for task in (process / "task").iterdir():
                    try:
                        module = crash_module(task)
                    except (OSError, ValueError):
                        continue
                    if module:
                        evidence = f"{module} ({crash_worker(task)})"
                        print("Emulator fault in", evidence, flush=True)
                        (output / "host-fault.txt").write_text(evidence + "\n", encoding="ascii")
                        return
        except (KeyError, OSError, ValueError):
            return

    threading.Thread(target=watch, daemon=True).start()
    return stopped
