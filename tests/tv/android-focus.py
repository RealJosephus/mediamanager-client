import io
import json
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

from PIL import Image
from fixtures import color

package = "dev.mediamanager.tv"
out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)


def adb(*args):
    return subprocess.check_output(["adb", *args], timeout=45)


def window():
    path = "/data/local/tmp/mm-tv.xml"
    xml = adb("shell", f"rm -f {path}; uiautomator dump {path} >/dev/null 2>&1; test -s {path} && cat {path} || true")
    marker = xml.find(b"<?xml")
    if marker < 0:
        return []
    xml = xml[marker:]
    (out / "window.xml").write_bytes(xml)
    return list(ET.fromstring(xml).iter("node"))


def focused():
    nodes = window()
    labels = [node.get("content-desc") or node.get("text") or "" for node in nodes if node.get("focused") == "true"]
    return next((label for label in labels if label), "")


def wait_focus(pattern):
    finish = time.monotonic() + 40
    while time.monotonic() < finish:
        value = focused()
        if re.fullmatch(pattern, value):
            return value
    raise AssertionError(f"Expected focus on {pattern}, found {value}")


def remote(key):
    adb("shell", "input", "keyevent", "KEYCODE_" + key)


def tap_label(pattern):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        for node in window():
            label = node.get("content-desc") or node.get("text") or ""
            if not re.fullmatch(pattern, label):
                continue
            left, top, right, bottom = map(int, re.findall(r"\d+", node.get("bounds")))
            adb("shell", "input", "tap", str((left + right) // 2), str((top + bottom) // 2))
            return
    raise AssertionError(f"Expected a visible {pattern}")


def wait_pixel(name, expected, point=(0.5, 0.5)):
    finish = time.monotonic() + 15
    while time.monotonic() < finish:
        data = adb("exec-out", "screencap", "-p")
        (out / (name + ".png")).write_bytes(data)
        with Image.open(io.BytesIO(data)).convert("RGB") as image:
            pixel = image.getpixel((int(image.width * point[0]), int(image.height * point[1])))
        if max(abs(a - b) for a, b in zip(pixel, expected)) <= 8:
            return pixel
        time.sleep(0.25)
    raise AssertionError(f"{name} expected {expected}, found {pixel}")


def press_track(name):
    remote("DPAD_CENTER")
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if any(node.get("content-desc") == name and node.get("checked") == "true" for node in window()):
            return
    raise AssertionError(f"{name} was not selected")


def track_below(pattern):
    remote("DPAD_DOWN")
    return wait_focus(pattern)


def focus_forward_from_tracks():
    if track_below("Play|Back 30 s") == "Play":
        remote("DPAD_RIGHT")
        wait_focus("Back 30 s")
    remote("DPAD_RIGHT")
    wait_focus("Forward 30 s")


def wait_transport(label, focus):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        nodes = window()
        active = next((node.get("content-desc") for node in nodes if node.get("focused") == "true"), None)
        if active == focus and any(node.get("content-desc") == label for node in nodes):
            return
    raise AssertionError(f"Expected {label} with focus on {focus}, found focus on {active}")


def check_thumbnail(index, centered=False):
    label = f"Photo {index:03d}.png"
    nodes = window()
    node = next(n for n in nodes if n.get("content-desc") == label and n.get("focused") == "true")
    left, top, right, bottom = map(int, re.findall(r"\d+", node.get("bounds")))
    adjacent_index = index + 1 if (index - 1) % 4 == 0 else index - 1
    neighbor = next(n for n in nodes if n.get("content-desc") == f"Photo {adjacent_index:03d}.png")
    other_left, _, other_right, _ = map(int, re.findall(r"\d+", neighbor.get("bounds")))
    if centered:
        viewport = next(n for n in nodes if n.get("class") == "android.widget.ScrollView" and node in n.iter())
        _, start, _, end = map(int, re.findall(r"\d+", viewport.get("bounds")))
        assert abs((top + bottom) / 2 - (start + end) / 2) <= 6, (label, node.get("bounds"), viewport.get("bounds"))
    expected = color(index)
    x, y = (left + right) // 2, top + (bottom - top) // 3
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        data = adb("exec-out", "screencap", "-p")
        image = Image.open(io.BytesIO(data)).convert("RGB")
        def matches(px, py, target=expected):
            return max(abs(a - b) for a, b in zip(image.getpixel((px, py)), target)) <= 8
        neighbor_color = color(adjacent_index)
        if matches(x, y) and matches((other_left + other_right) // 2, y, neighbor_color):
            def focus_edge(edge):
                return any(min(image.getpixel((px, y))) >= 245 for px in range(max(0, edge - 5), min(image.width, edge + 6)))
            assert focus_edge(left) and focus_edge(right), f"{label} lost its focus ring"
            assert not (focus_edge(other_left) or focus_edge(other_right)), f"{label} left a focus ring on its neighbor"
            edge_x = next(px for px in range(left, x + 1) if matches(px, y))
            edge_y = next(py for py in range(top, y + 1) if matches(x, py))
            assert not matches(edge_x + 1, edge_y + 1), f"{label} lost its rounded cover corners"
            (out / f"thumbnail-{index:03d}.png").write_bytes(data)
            print("Displayed recycled cover", label, expected, (edge_x, edge_y), flush=True)
            cover = sum(matches(px, y) for px in range(left, right))
            neighbor_cover = sum(matches(px, y, neighbor_color) for px in range(other_left, other_right))
            return cover, neighbor_cover
        time.sleep(0.2)
    raise AssertionError(f"{label} did not display its cached thumbnail")


def test_network_library(address):
    def reopen_library():
        adb("shell", "am", "force-stop", package)
        adb("shell", "am", "start", "-W", "-n", package + "/.MainActivity")
        tap_label("Media library")

    reopen_library()
    tap_label("Sign in to MediaManager Server")
    wait_focus("Close")
    for label, credential in [("Server URL", address), ("Username", "viewer"), ("Password", "tv-fixture-password")]:
        remote("DPAD_DOWN")
        wait_focus(label)
        adb("shell", "input", "text", credential)
        if label != "Password":
            assert any(node.get("content-desc") == label and node.get("text") == credential for node in window()), label
    remote("DPAD_DOWN")
    wait_focus("Sign in")
    remote("DPAD_CENTER")
    wait_focus("Network television")
    remote("DPAD_CENTER")
    wait_focus("Resume playback · 0:32")
    remote("DPAD_CENTER")
    wait_focus("Pause")
    wait_pixel("network-resume", (255, 0, 254))
    remote("BACK")
    wait_focus(r"Resume playback · 0:3\d")
    reopen_library()
    wait_focus("Network television")


try:
    memory = adb("shell", "cat", "/proc/meminfo").decode()
    ram = int(re.search(r"^MemTotal:\s+(\d+)", memory, re.M)[1])
    assert 1024 * 1024 <= ram <= 2 * 1024 * 1024, ram
    if len(sys.argv) > 2:
        test_network_library(sys.argv[2])
    adb("shell", "am", "force-stop", package)
    launch = adb("shell", "am", "start", "-W", "-n", package + "/.MainActivity").decode()
    assert "Status: ok" in launch, launch
    print(launch, ram, "KiB RAM", flush=True)
    wait_focus(r"Photo 001\.png")
    first_focused, second_resting = check_thumbnail(1)
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_RIGHT")
    wait_focus(r"Photo 002\.png")
    second_focused, first_resting = check_thumbnail(2)
    for focused_width, resting_width in ((first_focused, first_resting), (second_focused, second_resting)):
        assert abs(focused_width - resting_width * 1.035) <= 2, (focused_width, resting_width)
    delivered = adb("shell", "am", "instrument", "-w", "dev.mediamanager.tv.fixtures/.ScrollRemote")
    assert b"Delivered 36 D-pad presses" in delivered, delivered
    name = wait_focus(r"Photo \d{3}\.png")
    index = int(name[6:9])
    assert index == 2 + 36 * 4, (index, name)
    check_thumbnail(index, centered=True)
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_CENTER")
    wait_focus("Back to photos")
    pixel = wait_pixel("photo", color(index))
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    wait_focus(re.escape(name))
    check_thumbnail(index)
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_LEFT")
    wait_focus(re.escape(f"Photo {index - 1:03d}.png"))
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_UP")
    adjacent = f"Photo {index - 5:03d}.png"
    wait_focus(re.escape(adjacent))
    remote("DPAD_CENTER")
    wait_focus("Back to photos")
    adjacent_pixel = wait_pixel("adjacent-photo", color(index - 5))
    assert adjacent_pixel != pixel
    remote("DPAD_RIGHT")
    wait_focus("Previous photo")
    remote("DPAD_CENTER")
    wait_pixel("lightbox-previous", color(index - 6))
    remote("BACK")
    wait_focus(re.escape(f"Photo {index - 6:03d}.png"))
    check_thumbnail(index - 6)
    print(json.dumps({"selected": name, "pixel": pixel, "coldStartMs": int(re.search(r"TotalTime: (\d+)", launch)[1])}), flush=True)

    adb("shell", "am", "force-stop", package)
    adb("shell", "am", "start", "-W", "-n", package + "/.MainActivity")
    wait_focus(r"Photo 001\.png")
    remote("DPAD_CENTER")
    wait_focus("Back to photos")
    remote("DPAD_RIGHT")
    wait_focus("Previous photo")
    remote("DPAD_CENTER")
    wait_pixel("lightbox-last", color(256))
    remote("DPAD_RIGHT")
    wait_focus("Next photo")
    remote("DPAD_CENTER")
    wait_pixel("lightbox-first", color(1))
    remote("BACK")
    wait_focus(r"Photo 001\.png")
    remote("DPAD_UP")
    if wait_focus("Videos|Add photo") == "Add photo":
        remote("DPAD_LEFT")
        wait_focus("Videos")
    remote("DPAD_CENTER")
    wait_focus(r"Television colors\.mkv")
    remote("DPAD_CENTER")
    wait_focus("Pause")
    remote("DPAD_CENTER")
    wait_focus("Play")
    green = wait_pixel("video-paused", (0, 255, 0))
    remote("DPAD_UP")
    wait_focus("Audio and subtitles")
    remote("DPAD_RIGHT")
    wait_focus("Chapters")
    for chapter, color in [("Finale", (255, 0, 254)), ("Opening", (0, 255, 0))]:
        remote("DPAD_CENTER")
        wait_focus("Close")
        track_below("0:00 · Opening")
        if chapter == "Finale":
            track_below("0:30 · Finale")
        remote("DPAD_CENTER")
        wait_transport("Play", "Chapters")
        wait_pixel("chapter-" + chapter.lower(), color)
    remote("DPAD_LEFT")
    wait_focus("Audio and subtitles")
    remote("MEDIA_PLAY")
    wait_transport("Pause", "Audio and subtitles")
    remote("MEDIA_PLAY")
    wait_transport("Pause", "Audio and subtitles")
    remote("MEDIA_PAUSE")
    wait_transport("Play", "Audio and subtitles")
    remote("DPAD_CENTER")
    wait_focus("Close")
    track_below("Main · English")
    press_track(track_below("Commentary · French"))
    track_below("Off")
    track_below("Left · English")
    press_track(track_below("Right · French"))
    remote("BACK")
    wait_focus("Audio and subtitles")
    caption = (240 / 320, 32 / 180)
    wait_pixel("paused-subtitle", (0, 0, 255), caption)
    focus_forward_from_tracks()
    remote("DPAD_CENTER")
    magenta = wait_pixel("video-seek", (255, 0, 254))
    remote("DPAD_RIGHT")
    wait_focus("Statistics")
    remote("DPAD_CENTER")
    labels = [node.get("text", "") for node in window()]
    stats = next((label for label in labels if re.search(r"gpu-next|mediacodec_embed", label) and "h264" in label), None)
    assert stats, labels
    remote("DPAD_DOWN")
    wait_focus("Video output · Automatic")
    for mode, output in [("GPU", "gpu-next"), ("Decoder surface", "mediacodec_embed"), ("Automatic", "gpu-next")]:
        remote("DPAD_CENTER")
        wait_focus("Video output · " + mode)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if any(output in node.get("text", "") and "h264" in node.get("text", "") for node in window()):
                break
        else:
            raise AssertionError(f"{mode} did not select {output}")
        wait_pixel("video-" + output, (255, 0, 254))
        wait_pixel("subtitle-" + output, (0, 0, 255), caption)
    remote("DPAD_UP")
    wait_focus("Play|Back 30 s")
    remote("DPAD_UP")
    wait_focus("Audio and subtitles")
    remote("DPAD_CENTER")
    wait_focus("Close")
    track_below("Main · English")
    commentary = track_below("Commentary · French")
    assert any(node.get("content-desc") == commentary and node.get("checked") == "true" for node in window())
    press_track(track_below("Off"))
    remote("BACK")
    wait_focus("Audio and subtitles")
    wait_pixel("paused-subtitle-off", (255, 0, 254), caption)
    focus_forward_from_tracks()
    remote("MEDIA_PLAY_PAUSE")
    wait_transport("Pause", "Forward 30 s")
    remote("DPAD_CENTER")
    wait_transport("Replay", "Forward 30 s")
    remote("MEDIA_PLAY_PAUSE")
    wait_transport("Pause", "Forward 30 s")
    wait_pixel("replayed-video", (0, 255, 0))
    wait_focus("Forward 30 s")
    remote("BACK")
    wait_focus(r"Television colors\.mkv")
    print(json.dumps({"video": "Television colors.mkv", "paused": green, "seek": magenta, "statistics": stats}), flush=True)
finally:
    (out / "device.log").write_bytes(adb("logcat", "-d", "-s", "ReactNativeJS:V", "ReactNative:W", "AndroidRuntime:E", "MMPlayback:I"))
    adb("shell", "am", "force-stop", package)
