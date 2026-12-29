"""Play through the transparent GTK frontend on a Wayland compositor with a real Vulkan WSI surface."""
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import time

from PIL import Image

from desktop_controls import wait_for_pause

runtime = Path(os.environ["XDG_RUNTIME_DIR"])
output = Path(".test-output")
output.mkdir(exist_ok=True)
config = runtime / "sway.conf"
config.write_text("output * resolution 1280x800\nseat seat0 fallback true\ndefault_border none\n"
                  "xwayland disable\nfor_window [app_id=\".*\"] floating enable\n")
movie = Path(sys.argv[2]).resolve()
player = pointer = None


def wait(label, check):
    deadline = time.monotonic() + 35
    while time.monotonic() < deadline:
        if wm.poll() is not None or (player is not None and player.poll() is not None):
            raise RuntimeError(f"A process exited during {label}")
        result = check()
        if result:
            return result
        time.sleep(0.13)
    raise RuntimeError(f"Timed out during {label}")


def ipc(*args):
    value = json.loads(subprocess.check_output(["swaymsg", "-r", *args], text=True))
    if isinstance(value, list) and any(row.get("success") is False for row in value):
        raise RuntimeError(value)
    return value


def output_ready():
    # Sway creates both sockets before it starts processing IPC requests.
    # Retry only the initial read, never an action on the player window.
    try:
        outputs = ipc("-t", "get_outputs")
    except subprocess.CalledProcessError as error:
        if error.returncode != 1:
            raise
        return False
    return bool(outputs) and outputs[0].get("active")


def window():
    pending = [ipc("-t", "get_tree")]
    while pending:
        item = pending.pop()
        if item.get("pid") == player.pid and item.get("shell") == "xdg_shell":
            return item
        pending.extend(item.get("nodes", []) + item.get("floating_nodes", []))
    return {}


def point(frame, x, offset, press):
    bounds = ipc("-t", "get_outputs")[0]["rect"]
    pointer.stdin.write(f"{round(frame['x'] + x)} {frame['y'] + frame['height'] - offset} "
                        f"{bounds['width']} {bounds['height']} {int(press)}\n")
    pointer.stdin.flush()


def click(frame, x, *, offset=36):
    point(frame, x, offset, True)


def capture_controls():
    frame = window()["rect"]
    data = subprocess.check_output(["grim", "-t", "png", "-"])
    return Image.open(io.BytesIO(data)), frame["x"], frame["y"] + frame["height"]


def color(magenta=False):
    frame = window().get("rect")
    if not frame:
        return None
    data = subprocess.check_output(["grim", "-t", "png", "-"])
    with Image.open(io.BytesIO(data)) as image:
        x, y = frame["x"] + frame["width"] // 4, frame["y"] + frame["height"] // 2
        red, green, blue = rgb = image.convert("RGB").getpixel((x, y))
    return rgb if (min(red, blue) > 160 and green < 65 if magenta else green > 170 and max(red, blue) < 65) else None


with (output / "sway.log").open("w") as log:
    wm = subprocess.Popen(["sway", "-c", str(config)], stdout=log, stderr=subprocess.STDOUT)
    try:
        sock = wait("Sway IPC", lambda: next(runtime.glob("sway-ipc.*.sock"), None))
        os.environ["SWAYSOCK"] = str(sock)
        display = wait("Wayland display", lambda: next((p for p in runtime.glob("wayland-*") if p.is_socket()), None))
        os.environ["WAYLAND_DISPLAY"] = display.name
        wait("headless output", output_ready)
        pointer = subprocess.Popen([sys.argv[3]], stdin=subprocess.PIPE, text=True)
        wait("Wayland pointer capability", lambda: any(device["type"] == "pointer" for device in ipc("-t", "get_inputs")))
        player = subprocess.Popen([sys.argv[1], "--software-gpu", str(movie)])
        wait("React title", lambda: window().get("name") == movie.name + " | MediaManager")
        initial = window()
        assert initial["shell"] == "xdg_shell" and initial["app_id"]
        green = wait("video through the GTK window", color)
        wait_for_pause(wait, capture_controls, lambda delta: point(window()["rect"], 80 + delta, 36, False),
                       "wayland-before-pause.png")
        click(window()["rect"], 80)
        wait("WebKit pause", lambda: "(Paused)" in (window().get("name") or ""))
        ipc(f"[con_id={initial['id']}] resize set width 660 px height 425 px")
        wait("resized surface", lambda: window()["rect"]["width"] == 660 and color())
        frame = window()["rect"]
        click(frame, frame["width"] * 0.68, offset=80)
        magenta = wait("new paused frame", lambda: color(True))
        click(frame, frame["width"] - 36)
        wait("fullscreen surface", lambda: window().get("fullscreen_mode") and color(True))
        # Give GTK time to bind the newly connected seat keyboard before sending its first key.
        subprocess.run(["wtype", "-s", "650", "-k", "Escape", "-s", "100"], check=True)
        wait("restored size", lambda: window().get("rect") == frame)
        click(frame, 34, offset=frame["height"] - 34)
        wait("stop", lambda: window().get("name") == "MediaManager")
        ipc(f"[con_id={initial['id']}] kill")
        assert player.wait(timeout=5) == 0
        assert not window()
        print(json.dumps({"shell": initial["shell"], "green": green, "afterSeek": magenta,
                          "resized": frame, "fullscreen": True, "disposed": True}))
    finally:
        if sys.exc_info()[0] and "WAYLAND_DISPLAY" in os.environ:
            subprocess.run(["grim", str(output / "wayland-desktop.png")], check=False)
            subprocess.run(["swaymsg", "-t", "get_tree"], check=False)
        if player is not None and player.poll() is None:
            player.terminate()
            player.wait(timeout=10)
        if pointer is not None:
            pointer.stdin.close()
            pointer.wait(timeout=5)
        wm.terminate()
        wm.wait(timeout=10)
