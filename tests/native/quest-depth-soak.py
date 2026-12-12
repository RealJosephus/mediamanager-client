"""Record thirty minutes of focused OpenXR stereo movie playback on a physical Quest 3.

Start this collector before entering headset view. Play a 16:9 SDR movie with audio and
hard cuts, at normal speed, and enable the ZipDepth plugin. Keep the headset worn.
The output contains the raw measurements even when a session fails.
"""
import argparse
import hashlib
import math
import json
import os
from pathlib import Path
import queue
import re
import shlex
import subprocess
import threading
import time
import zipfile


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
        self.depth_range = None
        self.depth_changes = self.nonflat_samples = 0

    def add(self, row):
        if self.first is None:
            if row["audioPtsUs"] is None or row["depthPtsUs"] is None or row["paused"]:
                return False
            self.first = row
        require(row["plugin"] == "zipdepth" and (row["modelWidth"], row["modelHeight"]) == (512, 288)
                and row["depthActive"] is True, "The headset must keep the wide ZipDepth model enabled")
        require(row["sourceWidth"] > 0 and row["sourceWidth"] * 9 == row["sourceHeight"] * 16
                and all(row[k] == self.first[k] for k in ("sourceWidth", "sourceHeight", "periodUs")),
                "A stable 16:9 movie at the same nominal frame rate is required")
        require(row["discontinuities"] == self.first["discontinuities"], "The decoder timeline jumped during playback")
        require(0 <= row["lateResults"] <= row["completed"] <= row["submitted"] <= row["captured"]
                and 0 <= row["monoPairs"] <= row["eyePairs"], "Inconsistent depth pipeline counters")
        for key in ("totalInferenceMs", "maxInferenceMs", "totalPresentationThreadMs", "totalDeliveryMs", "maxDeliveryMs"):
            require(math.isfinite(row[key]) and row[key] >= 0, f"Invalid {key}")
        require(row["sessionNs"] == self.first["sessionNs"] and not row["paused"], "Playback restarted or paused")
        require(row["interruptions"] == self.first["interruptions"], "The focused depth session was interrupted")
        require(row["hardwareDecoder"].startswith("mediacodec"), "MediaCodec hardware decoding stopped")
        require(type(row["thermalStatus"]) is int and 0 <= row["thermalStatus"] <= 6, "The headset did not supply its thermal status")
        require(row["picturePtsUs"] is not None and row["audioPtsUs"] is not None, "Missing picture or audio clock")
        require(row["periodUs"] > 0 and 0 <= row["maxDepthAgeUs"] <= 2 * row["periodUs"], "Stale depth reached presentation")
        for track in ("audio", "subtitle"):
            applied = row.get(track + "DelayUs")
            adjustment = row.get("user" + track.title() + "DelayUs")
            require(type(applied) is int and type(adjustment) is int and abs(applied - adjustment - row["periodUs"]) <= 1,
                    f"Missing or incorrect {track} presentation delay")
        if row["depthPtsUs"] is not None:
            require(0 <= row["picturePtsUs"] - row["depthPtsUs"] <= 2 * row["periodUs"], "Invalid presented depth timestamp")
            bounds = row.get("inverseDepthLow"), row.get("inverseDepthHigh")
            require(all(type(value) in (float, int) and math.isfinite(value) for value in bounds)
                    and 0 <= bounds[0] <= bounds[1] <= 65504, "Invalid sampled inverse depth")
            # A fade or black frame can legitimately have no disparity. Never count it
            # as evidence that the texture changed between two different movie frames.
            if bounds[1] - bounds[0] > 1e-5:
                self.nonflat_samples += 1
                if self.depth_range is not None and bounds != self.depth_range:
                    self.depth_changes += 1
                self.depth_range = bounds
        if self.last is not None:
            delta = row["uptimeNs"] - self.last["uptimeNs"]
            require(0 < delta <= 3_000_000_000, "Missing continuous device samples")
            for key in ("xrFrames", "captured", "submitted", "completed", "picturePtsUs", "audioPtsUs"):
                require(row[key] > self.last[key], f"{key} stopped advancing")
            for key in ("cuts", "lateResults", "monoPairs", "totalInferenceMs", "maxInferenceMs",
                        "totalPresentationThreadMs", "totalDeliveryMs", "maxDeliveryMs", "maxDepthAgeUs"):
                require(row[key] >= self.last[key], f"{key} decreased during the run")
            require(row["eyePairs"] - row["monoPairs"] > self.last["eyePairs"] - self.last["monoPairs"],
                    "Only mono frames reached the stereo swapchain during the sample interval")
        offset = abs(audio_offset(row))
        require(row["audioSampleSpanNs"] >= 0, "Invalid audio clock sampling interval")
        self.max_offset_us = max(self.max_offset_us, offset)
        self.max_error_bound_us = max(self.max_error_bound_us, offset + row["audioSampleSpanNs"] / 2000)
        self.thermal.add(row["thermalStatus"])
        self.last = row
        self.samples += 1
        # A stall can leave both media clocks behind the device clock. Keep
        # recording until the movie itself has played for the entire interval.
        return (row["uptimeNs"] - self.first["uptimeNs"] >= REQUIRED_NS
                and all(row[k] - self.first[k] >= REQUIRED_NS // 1000 for k in ("picturePtsUs", "audioPtsUs")))

    def result(self):
        a, b = self.first, self.last

        def delta(name):
            return b[name] - a[name]

        seconds = delta("uptimeNs") / 1e9
        return {
            "elapsedSeconds": seconds,
            "sourceSize": [b["sourceWidth"], b["sourceHeight"]],
            "nominalPeriodUs": b["periodUs"],
            "audioDelayUs": b["audioDelayUs"], "subtitleDelayUs": b["subtitleDelayUs"],
            "framesPerSecond": {key: delta(key) / seconds for key in ("xrFrames", "captured", "submitted", "completed")},
            "stereoPairs": delta("eyePairs") - delta("monoPairs"), "monoPairs": delta("monoPairs"),
            "lateResults": delta("lateResults"),
            "meanImportInferenceTransferMs": delta("totalInferenceMs") / delta("completed"),
            "maxSessionImportInferenceTransferMs": b["maxInferenceMs"],
            "meanPresentationThreadMsPerXrFrame": delta("totalPresentationThreadMs") / delta("xrFrames"),
            "meanCaptureToQueueMs": delta("totalDeliveryMs") / delta("eyePairs"),
            "maxSessionCaptureToQueueMs": b["maxDeliveryMs"],
            "movieSeconds": delta("picturePtsUs") / 1e6, "audioSeconds": delta("audioPtsUs") / 1e6,
            "samples": self.samples, "sceneCuts": b["cuts"] - a["cuts"],
            "nonflatDepthSamples": self.nonflat_samples, "depthRangeChanges": self.depth_changes,
            "thermalStates": sorted(self.thermal), "maxDepthAgeUs": b["maxDepthAgeUs"],
            "maxAbsoluteAudioToQueueUs": self.max_offset_us,
            "maxAbsoluteAudioToQueueWithReadUncertaintyUs": self.max_error_bound_us,
        }


def check_result(result):
    require(result["elapsedSeconds"] >= REQUIRED_NS / 1e9, "Incomplete device coverage")
    require(result["movieSeconds"] >= REQUIRED_NS / 1e9, "Incomplete video coverage")
    require(result["audioSeconds"] >= REQUIRED_NS / 1e9, "Incomplete audio coverage")
    require(result["sceneCuts"] > 0, "The sample did not exercise a scene-cut reset")
    require(result["depthRangeChanges"] > 0, "GLES never sampled a changing non-flat depth map")
    require(result["maxAbsoluteAudioToQueueWithReadUncertaintyUs"] < 15_000,
            "Audio-to-stereo-queue alignment exceeded the 15 ms target")


def check_device(device):
    require(device["ro.product.device"].lower() == "eureka" and device["ro.product.model"].lower() == "quest 3"
            and device["ro.product.manufacturer"].lower() in {"meta", "oculus"}
            and "1" not in (device["ro.kernel.qemu"], device["ro.boot.qemu"]), "Connect and authorize a physical Quest 3")


def check_apks(digests, apk):
    require(digests and all(re.fullmatch(r"[a-f0-9]{64}", digest) for digest in digests), "Invalid installed APK hashes")
    if apk:
        with apk.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        require(digest in digests, "The installed APK differs from the requested build")


def release_identity(apk, path):
    """Match the installed distributor-signed APK against the CI payload inventory."""
    require(apk is not None, "A release manifest requires the exact installed APK")
    data = path.read_bytes()
    release = json.loads(data)
    require(release.get("schemaVersion") == 1 and release.get("target") == "android-quest"
            and release.get("variant") == "arm64-v8a" and "tauri-quest" in release.get("hosts", []),
            "Expected a Quest arm64 release manifest")
    revision = release.get("clientRevision", "")
    require(re.fullmatch(r"[a-f0-9]{40}", revision), "Missing client revision")
    original = release["product"]["sha256"]
    require(re.fullmatch(r"[a-f0-9]{64}", original), "Missing packaged APK hash")
    members = release["members"]
    required = {"AndroidManifest.xml", "classes.dex"} | {
        "lib/arm64-v8a/" + name for name in (
            "libmediamanager_quest.so", "libmediamanager_depth.so", "libncnn.so", "libopenxr_loader.so", "libmpv.so")}
    require(required.issubset(members), "Missing playback or depth runtime in the release inventory")
    # APK signature blocks do not change ZIP entries. APK v1 signing may also
    # add a JAR manifest and signer files. Check any such entries already in CI.
    signing = re.compile(r"META-INF/(?:MANIFEST\.MF|[A-Za-z0-9_-]{1,8}\.(?:SF|RSA|DSA|EC))")
    seen = set()
    with zipfile.ZipFile(apk) as archive:
        for entry in archive.infolist():
            if entry.is_dir():
                continue
            name = entry.filename
            require(name not in seen, f"Duplicate APK member {name}")
            seen.add(name)
            if name not in members and signing.fullmatch(name):
                continue
            require(name in members and entry.file_size == members[name]["bytes"], f"Unexpected APK member {name}")
            with archive.open(entry) as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
            require(digest == members[name]["sha256"], f"Changed APK member {name}")
    require(set(members).issubset(seen), "Missing members in installed APK")
    return {"clientRevision": revision, "manifestSha256": hashlib.sha256(data).hexdigest(),
            "productSha256": original, "memberCount": len(members)}


def verify(path, apk=None, manifest=None):
    """Recompute a captured report. This checks consistency, not hardware provenance."""
    observation = Observation()
    pid = None
    finished = False
    with path.open(encoding="utf-8") as receipt:
        def read(kind):
            row = json.loads(next(receipt, "{}"))
            require(row.pop("kind", None) == kind, f"Expected a {kind} record")
            return row

        device = read("device")
        check_device(device["properties"])
        check_apks(device["apkSha256"], apk)
        if manifest or "release" in device:
            require(manifest and len(device["apkSha256"]) == 1, "Expected one signed APK and its release manifest")
            require(release_identity(apk, manifest) == device.get("release"), "Release evidence differs from the receipt")
        while not finished:
            row = read("sample")
            if pid is None:
                pid = row["pid"]
                require(isinstance(pid, str) and pid.isdecimal(), "Missing immersive process")
            require(row["pid"] == pid, "The immersive process changed")
            finished = observation.add(row)
        result = observation.result()
        check_result(result)
        require(read("summary") == result, "The recorded summary differs from the samples")
        require(read("complete") == {"process": PROCESS} and next(receipt, None) is None,
                "The collection did not finish normally")
        return result


def collect(args):
    adb = [args.adb] + (["-s", args.serial] if args.serial else [])

    def command(*words):
        return subprocess.check_output(adb + list(words), text=True, timeout=15).strip()

    def prop(name):
        return command("shell", "getprop", name)

    device = {name: prop(name) for name in ("ro.product.device", "ro.product.model", "ro.product.manufacturer",
              "ro.kernel.qemu", "ro.boot.qemu", "ro.build.fingerprint")}
    check_device(device)
    installed = command("shell", "pm", "path", "dev.mediamanager.client").splitlines()
    require(installed and all(line.startswith("package:") for line in installed), "Install the client APK first")
    packages = [command("shell", "sha256sum", shlex.quote(line[8:])).split()[0] for line in installed]
    check_apks(packages, args.apk)
    identity = {"properties": device, "apkSha256": packages}
    if args.release_manifest:
        require(len(packages) == 1, "Expected the single APK from the Quest distribution")
        identity["release"] = release_identity(args.apk, args.release_manifest)
    original = prop("log.tag." + TAG)
    with args.output.open("x", encoding="utf-8") as output:
        def write(kind, data):
            output.write(json.dumps({"kind": kind, **data}, allow_nan=False) + "\n")
            output.flush()

        write("device", identity)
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
            check_result(result)
            require(command("shell", "pidof", PROCESS) == pid, "The immersive process ended before validation")
            write("complete", {"process": PROCESS})
            print(json.dumps(result, indent=2))
        except (Exception, KeyboardInterrupt) as error:
            write("incomplete", {"reason": str(error) or "Interrupted"})
            raise
        finally:
            try:
                if process is not None:
                    process.terminate()
                    try:
                        process.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=10)
            finally:
                command("shell", "setprop", "log.tag." + TAG, shlex.quote(original))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("output", type=Path, nargs="?", help="JSONL receipt file")
    parser.add_argument("--verify", action="store_true", help="Recompute an existing report offline without ADB")
    parser.add_argument("--apk", type=Path, help="Require a matching SHA-256 for this exact client APK")
    parser.add_argument("--release-manifest", type=Path, help="Check all installed APK members against build-manifest.json")
    parser.add_argument("--check-build", action="store_true", help="Check the APK and release manifest without a device or receipt")
    parser.add_argument("--adb", default=os.environ.get("ADB", "adb"), help="Android Debug Bridge executable")
    parser.add_argument("--serial", help="ADB serial when multiple Android devices are connected")
    parser.add_argument("--start-timeout", type=int, default=300, help="Seconds allowed to open the movie and start the model")
    options = parser.parse_args()
    if options.check_build:
        if options.output or options.verify or not options.apk or not options.release_manifest:
            parser.error("--check-build requires only --apk and --release-manifest")
        print(json.dumps(release_identity(options.apk, options.release_manifest), indent=2))
    elif not options.output or options.release_manifest and not options.apk:
        parser.error("Provide a receipt path, and use --apk with --release-manifest")
    elif options.verify:
        print(json.dumps(verify(options.output, options.apk, options.release_manifest), indent=2))
    else:
        collect(options)
