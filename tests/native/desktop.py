"""Exercise the installed GTK WebView and mpv together on a composited X11 desktop."""
import json
import re
import subprocess
import sys
import time
from contextlib import closing
from pathlib import Path

from PIL import ImageGrab
from Xlib.display import Display


def command(*args):
    return subprocess.check_output(args, text=True).strip()


def wait_for_desktop():
    with closing(Display()) as display:
        screen = display.get_default_screen()
        selections = {name: display.intern_atom(name) for name in (f"WM_S{screen}", f"_NET_WM_CM_S{screen}")}
        deadline = time.monotonic() + 15
        while True:
            missing = [name for name, atom in selections.items() if not display.get_selection_owner(atom)]
            if not missing:
                return
            if time.monotonic() >= deadline:
                raise RuntimeError(f"No X11 selection owner for {', '.join(missing)}")
            time.sleep(0.1)


def wait_for(description, check):
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"Desktop player exited with {process.returncode}")
        result = check()
        if result:
            return result
        time.sleep(0.12)
    raise AssertionError(description)


def find_window(title):
    found = subprocess.run(["xdotool", "search", "--onlyvisible", "--name", title], capture_output=True, text=True)
    return found.stdout.splitlines()[0] if found.returncode == 0 else None


def geometry():
    info = command("xwininfo", "-id", window)
    return tuple(int(re.search(key + r":\s+(-?\d+)", info)[1])
                 for key in ["Absolute upper-left X", "Absolute upper-left Y", "Width", "Height"])


def pixel():
    x, y, w, h = geometry()
    return ImageGrab.grab().getpixel((x + w // 2, y + h // 2))[:3]

def green_pixel():
    p = pixel()
    return p if p[1] > 170 and max(p[0], p[2]) < 65 else None


def magenta_pixel():
    p = pixel()
    return p if min(p[0], p[2]) > 150 and p[1] < 65 else None


def click(x_fraction=None, right=None):
    x, y, w, h = geometry()
    cx = x + (w - right if right else round(w * x_fraction))
    command("xdotool", "mousemove", "--sync", str(cx), str(y + h - 36))
    time.sleep(0.15)
    command("xdotool", "click", "1")


fixture = Path(sys.argv[2]).resolve()
wait_for_desktop()
process = subprocess.Popen([sys.argv[1], "--software-gpu", str(fixture)])
try:
    window = wait_for("The React controls did not receive the native file", lambda: find_window(re.escape(fixture.name) + r" \| MediaManager$"))
    command("xdotool", "windowactivate", "--sync", window)
    green = wait_for("Transparent WebKitGTK did not reveal the native video", green_pixel)
    click(x_fraction=0.045)
    wait_for("The on-screen pause button did not pause mpv", lambda: "(Paused)" in command("xdotool", "getwindowname", window))
    command("xdotool", "windowsize", "--sync", window, "660", "425")
    wait_for("The video surface did not follow the resized controls", lambda: geometry()[2:] == (660, 425) and green_pixel())
    click(x_fraction=0.68)
    magenta = wait_for("Seeking from the WebView did not change the decoded picture", magenta_pixel)
    click(right=85)
    wait_for("The native window did not enter fullscreen", lambda: "_NET_WM_STATE_FULLSCREEN" in command("xprop", "-id", window, "_NET_WM_STATE"))
    wait_for("The native video did not follow fullscreen", magenta_pixel)
    command("xdotool", "key", "Escape")
    wait_for("Escape did not exit fullscreen", lambda: "_NET_WM_STATE_FULLSCREEN" not in command("xprop", "-id", window, "_NET_WM_STATE"))
    click(right=40)
    wait_for("Stop did not release the active file", lambda: command("xdotool", "getwindowname", window) == "MediaManager")
    print(json.dumps({"green": green, "afterSeek": magenta, "resized": [660, 425], "fullscreen": True, "stopped": True}))
finally:
    if sys.exc_info()[0]:
        directory = Path(".test-output")
        directory.mkdir(exist_ok=True)
        ImageGrab.grab().save(directory / "native-desktop.png")
        print(command("xwininfo", "-root", "-tree"), file=sys.stderr)
    if process.poll() is None:
        subprocess.run(["xdotool", "key", "alt+F4"], check=False)
        try:
            exit_code = process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.terminate()
            exit_code = process.wait(timeout=5)
            if not sys.exc_info()[0]:
                raise AssertionError(f"Desktop player did not exit cleanly after Alt+F4 (code {exit_code})")
        if not sys.exc_info()[0] and exit_code != 0:
            raise AssertionError(f"Desktop player exited with non-zero status {exit_code}")
