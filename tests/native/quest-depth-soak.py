"""Record thirty minutes of focused OpenXR stereo movie playback on a physical Quest 3.

Start this collector before entering headset view. Play a 16:9 SDR movie with audio and
hard cuts, at normal speed, and enable the ZipDepth plugin. Keep the headset worn.
The output contains the raw measurements even when a session fails.
"""
import argparse
import json
import os
from pathlib import Path
import queue
import re
import shlex
import subprocess
import threading
import time


TAG = "MMDepthSoak"
PROCESS = "dev.mediamanager.client:immersive"
REQUIRED_NS = 1800 * 10**9
LOG_LINE = re.compile(r"^\s*\d+\.\d+\s+(\d+)\s+\d+\s+D\s+MMDepthSoak\s*:\s*(\{.*\})\s*$")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def audio_offset(row):
    # Both samples use CLOCK_MONOTONIC. Project the latency-corrected audio clock
    # back to when the first stereo pair for this picture was queued to the compositor.
    elapsed_us = (row["audioSampleNs"] - row["pictureQueuedNs"]) / 1000
    require(0 <= elapsed_us <= 2 * row["periodUs"], "No newly queued movie frame at the audio sample")
    return row["audioPtsUs"] - elapsed_us - row["picturePtsUs"]


class Observation:
    def __init__(self):
        self.first = self.last = None
        self.samples = 0
        self.max_offset_us = self.max_error_bound_us = 0
        self.thermal = set()

    def add(self, row):
        if self.first is None:
            if row["audioPtsUs"] is None or row["depthPtsUs"] is None or row["paused"]:
                return False
            require(row["plugin"] == "zipdepth" and (row["modelWidth"], row["modelHeight"]) == (512, 288),
                    "The headset must be running the published wide ZipDepth model")
            self.first = row
        require(row["sessionNs"] == self.first["sessionNs"] and not row["paused"], "Playback restarted or paused")
        require(row["interruptions"] == self.first["interruptions"], "The focused depth session was interrupted")
        require(row["hardwareDecoder"].startswith("mediacodec"), "MediaCodec hardware decoding stopped")
        require(isinstance(row["thermalStatus"], int), "The headset did not supply its thermal status")
        require(row["picturePtsUs"] is not None and row["audioPtsUs"] is not None, "Missing picture or audio clock")
        require(row["periodUs"] > 0 and 0 <= row["maxDepthAgeUs"] <= 2 * row["periodUs"], "Stale depth reached presentation")
        if row["depthPtsUs"] is not None:
            require(0 <= row["picturePtsUs"] - row["depthPtsUs"] <= 2 * row["periodUs"], "Invalid presented depth timestamp")
        if self.last is not None:
            delta = row["uptimeNs"] - self.last["uptimeNs"]
            require(0 < delta <= 3_000_000_000, "Missing continuous device samples")
            for key in ("xrFrames", "captured", "submitted", "completed", "picturePtsUs", "audioPtsUs"):
                require(row[key] > self.last[key], f"{key} stopped advancing")
            require(row["eyePairs"] - row["monoPairs"] > self.last["eyePairs"] - self.last["monoPairs"],
                    "Only mono frames reached the stereo swapchain during the sample interval")
        offset = abs(audio_offset(row))
        require(row["audioSampleSpanNs"] >= 0, "Invalid audio clock sampling interval")
        self.max_offset_us = max(self.max_offset_us, offset)
        self.max_error_bound_us = max(self.max_error_bound_us, offset + row["audioSampleSpanNs"] / 2000)
        self.thermal.add(row["thermalStatus"])
        self.last = row
        self.samples += 1
        return row["uptimeNs"] - self.first["uptimeNs"] >= REQUIRED_NS

    def result(self):
        a, b = self.first, self.last
        return {
            "elapsedSeconds": (b["uptimeNs"] - a["uptimeNs"]) / 1e9,
            "movieSeconds": (b["picturePtsUs"] - a["picturePtsUs"]) / 1e6,
            "samples": self.samples, "sceneCuts": b["cuts"] - a["cuts"],
            "thermalStates": sorted(self.thermal), "maxDepthAgeUs": b["maxDepthAgeUs"],
            "maxAbsoluteAudioToQueueUs": self.max_offset_us,
            "maxAbsoluteAudioToQueueWithReadUncertaintyUs": self.max_error_bound_us,
        }


def collect(args):
    adb = [args.adb] + (["-s", args.serial] if args.serial else [])

    def command(*words):
        return subprocess.check_output(adb + list(words), text=True, timeout=15).strip()

    def prop(name):
        return command("shell", "getprop", name)

    device = {name: prop(name) for name in ("ro.product.device", "ro.product.model", "ro.product.manufacturer",
              "ro.kernel.qemu", "ro.boot.qemu", "ro.build.fingerprint")}
    require(device["ro.product.device"].lower() == "eureka" and device["ro.product.model"].lower() == "quest 3"
            and device["ro.product.manufacturer"].lower() in {"meta", "oculus"}
            and "1" not in (device["ro.kernel.qemu"], device["ro.boot.qemu"]), "Connect and authorize a physical Quest 3")
    installed = command("shell", "pm", "path", "dev.mediamanager.client").splitlines()
    require(installed and all(line.startswith("package:") for line in installed), "Install the client APK first")
    packages = [command("shell", "sha256sum", shlex.quote(line[8:])).split()[0] for line in installed]
    original = prop("log.tag." + TAG)
    with args.output.open("x", encoding="utf-8") as output:
        def write(kind, data):
            output.write(json.dumps({"kind": kind, **data}, allow_nan=False) + "\n")
            output.flush()

        write("device", {"properties": device, "apkSha256": packages})
        process = None
        try:
            command("shell", "setprop", "log.tag." + TAG, "DEBUG")
            # Only accept records produced after this invocation, even if logcat retained an old session.
            earliest = float(command("shell", "cat", "/proc/uptime").split()[0]) * 1e9
            process = subprocess.Popen(adb + ["logcat", "-T", "1", "-v", "epoch", TAG + ":D", "*:S"],
                                       stdout=subprocess.PIPE, text=True, encoding="utf-8", errors="replace")
            lines = queue.Queue()

            def read():
                for line in process.stdout:
                    lines.put(line)
                lines.put(None)

            threading.Thread(target=read, daemon=True).start()
            print("Enter headset view with ZipDepth enabled. Waiting for the first stereo and audio sample.", flush=True)
            observation = Observation()
            deadline = time.monotonic() + args.start_timeout
            pid = None
            while True:
                try:
                    line = lines.get(timeout=max(0, deadline - time.monotonic()))
                except queue.Empty:
                    raise ValueError("Timed out waiting for live headset telemetry") from None
                require(line is not None, "The ADB log stream ended")
                match = LOG_LINE.match(line)
                if not match:
                    continue
                row = json.loads(match[2])
                if row["uptimeNs"] < earliest:
                    continue
                if pid is None:
                    pid = command("shell", "pidof", PROCESS)
                require(match[1] == pid, "The diagnostic record does not belong to the same immersive process")
                write("sample", {"pid": pid, **row})
                if observation.add(row):
                    break
                if observation.first is not None:
                    deadline = time.monotonic() + 8
            result = observation.result()
            write("summary", result)
            require(result["sceneCuts"] > 0, "The sample did not exercise a scene-cut reset")
            require(result["maxAbsoluteAudioToQueueWithReadUncertaintyUs"] < 15_000,
                    "Audio-to-stereo-queue alignment exceeded the 15 ms target")
            require(command("shell", "pidof", PROCESS) == pid, "The immersive process ended before validation")
            write("complete", {"process": PROCESS})
            print(json.dumps(result, indent=2))
        except (Exception, KeyboardInterrupt) as error:
            write("incomplete", {"reason": str(error) or "Interrupted"})
            raise
        finally:
            if process is not None:
                process.terminate()
                process.wait(timeout=10)
            command("shell", "setprop", "log.tag." + TAG, shlex.quote(original))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("output", type=Path, help="New JSONL receipt file")
    parser.add_argument("--adb", default=os.environ.get("ADB", "adb"), help="Android Debug Bridge executable")
    parser.add_argument("--serial", help="ADB serial when multiple Android devices are connected")
    parser.add_argument("--start-timeout", type=int, default=300, help="Seconds allowed to open the movie and start the model")
    collect(parser.parse_args())
