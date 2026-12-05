import io
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

from PIL import Image

apk, fixture, output = map(Path, sys.argv[1:])
output.mkdir(parents=True, exist_ok=True)
package = "dev.mediamanager.client"
filename = "MediaManager Colors.mkv"
hierarchy = "/data/local/tmp/mediamanager-tauri.xml"


def adb(*args):
    return subprocess.check_output(["adb", *map(str, args)], timeout=40)


def screen():
    adb("shell", "uiautomator", "dump", hierarchy)
    data = adb("exec-out", "cat", hierarchy)
    (output / "window.xml").write_bytes(data)
    return list(ET.fromstring(data).iter("node"))


def label(node):
    return node.get("text") or node.get("content-desc") or ""


def tap(node, fraction=0.5):
    left, top, right, bottom = map(int, re.findall(r"\d+", node.get("bounds")))
    adb("shell", "input", "tap", round(left + (right - left) * fraction), (top + bottom) // 2)


def find(name, seconds=25):
    deadline = time.monotonic() + seconds
    while True:
        nodes = screen()
        for node in nodes:
            if label(node) == name:
                return node
        if time.monotonic() >= deadline:
            raise AssertionError(f"Cannot find {name}: {[label(n) for n in nodes if label(n)]}")
        time.sleep(0.25)


def choose():
    tap(find("Open file"))
    deadline = time.monotonic() + 16
    while True:
        nodes = [node for node in screen() if node.get("package", "").endswith("documentsui")]
        if nodes:
            break
        if time.monotonic() >= deadline:
            raise AssertionError("The Android document picker did not become the foreground activity")
    if not any(label(n) == filename for n in nodes):
        drawer = next((n for n in nodes if label(n) in ("Show roots", "Show navigation drawer", "Open navigation drawer")), None)
        if drawer is not None:
            tap(drawer)
            tap(find("Downloads"))
    item = find(filename)
    assert item.get("package", "").endswith("documentsui"), item.attrib
    tap(item)


def color(expected):
    deadline = time.monotonic() + 22
    while True:
        data = adb("exec-out", "screencap", "-p")
        (output / "screen.png").write_bytes(data)
        image = Image.open(io.BytesIO(data)).convert("RGB")
        pixel = image.getpixel((image.width // 2, image.height // 2))
        if all(abs(a - b) < 30 for a, b in zip(pixel, expected)):
            print("Tauri Android screen", image.size, pixel, flush=True)
            return
        if time.monotonic() > deadline:
            raise AssertionError(f"Expected {expected}, read {pixel}")
        time.sleep(0.25)


adb("install", "--no-incremental", "-r", apk)
adb("push", fixture, "/sdcard/Download/" + filename)
adb("shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
    "-d", "file:///sdcard/Download/MediaManager%20Colors.mkv")
log = (output / "device.log").open("wb")
logger = subprocess.Popen(["adb", "logcat", "-T", "1", "-b", "all", "-s", "ActivityManager:I",
                           "ActivityTaskManager:I", "AndroidRuntime:E", "lowmemorykiller:I", "am_kill:I",
                           "am_proc_died:I", "libc:F", "DEBUG:F", "chromium:W", "Tauri:V"], stdout=log)
try:
    adb("shell", "wm", "user-rotation", "lock", "0")
    adb("shell", "am", "start", "-W", "-n", package + "/.MainActivity")
    choose()
    tap(find("Pause"))
    find("Play")
    find(filename)
    color((0, 255, 0))
    tap(find("Seek"), 0.72)
    color((255, 0, 255))
    tap(find("Stop playback"))
    color((0, 0, 0))
    find("Open file")
    assert not any(label(n) == filename for n in screen())
    print("System document picker, shared React transport, paused seek and stop passed", flush=True)
except Exception:
    (output / "failure.png").write_bytes(adb("exec-out", "screencap", "-p"))
    for application in (package, "com.google.android.documentsui"):
        report = adb("shell", "dumpsys", "activity", "exit-info", application)
        (output / (application + "-exit.txt")).write_bytes(report)
        print(report.decode(errors="replace")[-3500:])
    raise
finally:
    logger.terminate()
    logger.wait(timeout=10)
    log.close()
    adb("shell", "am", "force-stop", package)
