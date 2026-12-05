import io
import json
import re
import subprocess
import sys
import time
from pathlib import Path

from PIL import Image

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
package = "dev.mediamanager.surfacetest"


def adb(*args):
    return subprocess.check_output(["adb", *args], timeout=30)


def observe(name, predicate, expected):
    deadline = time.monotonic() + 35
    last = None
    pixel = None
    while time.monotonic() < deadline:
        lines = adb("logcat", "-d", "-s", "MMTv:I", "-v", "raw").decode(errors="replace").splitlines()
        states = [line for line in lines if line.startswith("{")]
        if states:
            last = json.loads(states[-1])
        if last and predicate(last):
            data = adb("exec-out", "screencap", "-p")
            image = Image.open(io.BytesIO(data)).convert("RGB")
            pixel = image.getpixel((image.width // 2, image.height // 2))
            if all(abs(a - b) < 30 for a, b in zip(pixel, expected)):
                (out / (name + ".png")).write_bytes(data)
                print(name, image.size, pixel, last, flush=True)
                return last
        time.sleep(0.35)
    raise AssertionError(f"{name}: last state {last}, center pixel {pixel}")


try:
    features = adb("shell", "pm", "list", "features").decode()
    assert "android.software.leanback" in features
    mem = adb("shell", "cat", "/proc/meminfo").decode()
    kb = int(re.search(r"^MemTotal:\s+(\d+)", mem, re.M)[1])
    assert 1024 * 1024 <= kb <= 2 * 1024 * 1024, kb
    print("Android TV", adb("shell", "getprop", "ro.build.fingerprint").decode().strip(), kb, "KiB RAM", flush=True)
    adb("install", "--no-streaming", "--no-incremental", "-r", sys.argv[2])
    adb("logcat", "-c")
    adb("shell", "am", "start", "-W", "-n", package + "/.TvOutputActivity")
    gpu = observe("gpu", lambda s: s["statistics"].get("output") == "gpu-next" and 0.1 < s["time"] < 29, (0, 255, 0))
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_CENTER")
    direct = observe("direct", lambda s: s["statistics"].get("output") == "mediacodec_embed"
                     and s["statistics"].get("hardwareDecoder") == "mediacodec" and s["time"] > gpu["time"], (0, 255, 0))
    assert direct["title"] == gpu["title"] and abs(direct["duration"] - 60) < 0.2
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_RIGHT")
    observe("direct-seek", lambda s: s["paused"] and abs(s["time"] - 40) < 0.1
            and s["statistics"].get("output") == "mediacodec_embed", (255, 0, 255))
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_CENTER")
    observe("gpu-restored", lambda s: s["paused"] and abs(s["time"] - 40) < 0.1
            and s["statistics"].get("output") == "gpu-next", (255, 0, 255))
    adb("shell", "input", "keyevent", "KEYCODE_MEDIA_STOP")
    observe("stopped", lambda s: s["title"] is None and s["time"] == 0, (0, 0, 0))
    adb("shell", "am", "force-stop", package)
    (out / "transport.log").write_bytes(adb("logcat", "-d", "-s", "MMTv:V", "MMPlayback:V", "MediaCodec:I"))
    adb("logcat", "-c")
    adb("shell", "am", "start", "-W", "-n", package + "/.TvOutputActivity", "--ez", "pressure", "true")
    stress = observe("high-rate-gpu", lambda s: s.get("title") == "Television pressure.mp4"
                     and s["statistics"].get("output") == "gpu-next" and 0 < s["time"] < 15, (0, 255, 0))
    observed = observe("high-rate-output", lambda s: s.get("title") == stress["title"]
                       and s["time"] >= 12 and s["statistics"].get("output") in ("mediacodec_embed", "gpu-next"),
                       (0, 255, 0))
    policy_log = adb("logcat", "-d", "-s", "MMPlayback:I", "-v", "raw").decode(errors="replace")
    changed = "GPU dropped frames in two consecutive windows" in policy_log
    print("Automatic transition requested on the 120 fps source:", changed, "observed output:", observed["statistics"], flush=True)
    if changed:
        observe("automatic-direct", lambda s: s.get("title") == stress["title"]
                and s["statistics"].get("output") == "mediacodec_embed"
                and s["statistics"].get("hardwareDecoder") == "mediacodec", (0, 255, 0))
    else:
        assert observed["statistics"]["output"] == "gpu-next"
finally:
    (out / "device.log").write_bytes(adb("logcat", "-d", "-s", "MMTv:V", "MMPlayback:V", "MediaCodec:I", "AndroidRuntime:E", "DEBUG:F"))
    adb("shell", "am", "force-stop", package)
