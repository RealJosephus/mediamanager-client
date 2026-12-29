"""Verify composited pixels and deliver touch input through the real Android WebView."""
import io
import json
from pathlib import Path
import subprocess
import sys
import time
from PIL import Image

out = Path(sys.argv[1])
package = "dev.mediamanager.surfacetest"


def adb(*args):
    return subprocess.check_output(["adb", *args], timeout=20)


def surface_events():
    events = adb("exec-out", "run-as", package, "cat", "files/surface-events.txt")
    (out / "surface-events.txt").write_bytes(events)
    return events


def wait_event(event, count=1):
    deadline = time.monotonic() + 16
    while True:
        events = surface_events()
        if events.count(event) >= count:
            return events
        if time.monotonic() >= deadline:
            raise AssertionError(f"Expected {count} occurrence(s) of {event!r} in {events!r}")
        time.sleep(0.25)


def frame():
    png = adb("exec-out", "screencap", "-p")
    (out / "screen.png").write_bytes(png)
    return Image.open(io.BytesIO(png)).convert("RGB")


def wait_pixels(color, *, inset=False, landscape=False):
    deadline = time.monotonic() + 28
    while time.monotonic() < deadline:
        screen = frame()
        width, height = screen.size
        rgb = screen.getpixel((width // 2, height // 2))
        if all(abs(a - b) < 30 for a, b in zip(rgb, color)) and (not landscape or width > height):
            has_insets = max(screen.getpixel((width // 12, height // 2))) < 20 and max(screen.getpixel((width * 11 // 12, height // 2))) < 20
            if not inset or has_insets:
                print("Screen", screen.size, "center", rgb, "inset", inset, flush=True)
                return
        time.sleep(0.25)
    raise AssertionError(f"Expected {color}, last center was {rgb} at {screen.size}")


def tap(label):
    deadline = time.monotonic() + 30
    screen = frame()
    while time.monotonic() < deadline:
        lines = adb("logcat", "-d", "-v", "raw", "-s", "MMControls:I").decode().splitlines()
        for line in reversed(lines):
            if not line[:1].isdigit():
                continue
            left, top, width, height, controls = line.split(" ", 4)
            width, height = int(width), int(height)
            if (width > height) != (screen.width > screen.height) or min(width, height) == 0:
                continue
            x, y = json.loads(controls)[label]
            adb("shell", "input", "tap", str(round(int(left) + x * width)), str(round(int(top) + y * height)))
            return
        time.sleep(0.25)
    raise AssertionError(f"Android WebView did not expose the {label} control")


try:
    adb("shell", "input", "keyevent", "KEYCODE_WAKEUP")
    adb("shell", "wm", "dismiss-keyguard")
    adb("shell", "settings", "put", "secure", "immersive_mode_confirmations", "confirmed")
    adb("shell", "settings", "put", "system", "accelerometer_rotation", "0")
    adb("shell", "settings", "put", "system", "user_rotation", "0")
    (out / "memory.txt").write_bytes(b"Before launching the player\n" + adb("shell", "cat", "/proc/meminfo"))
    adb("shell", "am", "start", "-W", "-n", package + "/.SurfaceActivity")
    green, magenta = (0, 255, 0), (255, 0, 255)
    wait_pixels(green)
    tap("Document")
    deadline = time.monotonic() + 16
    retry = time.monotonic() + 4
    while b"Playing from a MediaStore descriptor" not in surface_events():
        if time.monotonic() > deadline:
            raise AssertionError("The Android document did not open")
        if time.monotonic() >= retry and b"Activated Document" not in adb("logcat", "-d", "-s", "MMControls:I"):
            tap("Document")
            retry = time.monotonic() + 4
        time.sleep(0.25)
    tap("Pause")
    tap("Resize")
    wait_pixels(green, inset=True)
    tap("Seek")
    wait_pixels(magenta, inset=True)
    tap("Recreate")
    wait_event(b"Restored paused at ")
    wait_pixels(magenta, inset=True)
    adb("shell", "settings", "put", "system", "user_rotation", "1")
    wait_pixels(magenta, landscape=True)
    tap("End")
    wait_event(b"Detached completed document")
    wait_event(b"Playing from a MediaStore descriptor", 2)
    wait_pixels(green, landscape=True)
    tap("Stop")
    wait_pixels((0, 0, 0))
    tap("Document")
    wait_pixels(green, landscape=True)
    wait_event(b"Playing from a MediaStore descriptor", 3)
    tap("Close")
    wait_pixels((0, 0, 0))
    logs = wait_event(b"Closed the video surface").decode()
    print(logs)
    assert "Stopped document" in logs and logs.count("Playing from a MediaStore descriptor") >= 3
    assert "Released the MediaStore document" in logs
    assert '"output":"gpu-next"' in logs and '"context":"android"' in logs and "Closed the video surface" in logs
except Exception:
    frame()
    with (out / "memory.txt").open("ab") as memory:
        memory.write(b"After the failure\n" + adb("shell", "cat", "/proc/meminfo"))
    (out / "activity-exit.txt").write_bytes(adb("shell", "dumpsys", "activity", "exit-info", package))
    print(adb("logcat", "-d", "-s", "MMSurface:I", "AndroidRuntime:E").decode(errors="replace")[-8000:])
    print(adb("logcat", "-d", "-t", "1500").decode(errors="replace")[-42000:])
    raise
finally:
    adb("shell", "am", "force-stop", package)
