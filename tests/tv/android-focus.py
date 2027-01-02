import io
import json
import re
import socket
import subprocess
import sys
import time
import traceback
import unittest
import urllib.request
import uuid
import xml.etree.ElementTree as ET
from contextlib import contextmanager
from functools import partial, wraps
from pathlib import Path

from PIL import Image
from fixtures import color
from reader.device import read_books

package = "dev.mediamanager.tv"
if len(sys.argv) != 3:
    raise SystemExit("usage: android-focus.py OUTPUT FIXTURE_URL")
out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
reader = None


def adb(*args):
    return subprocess.check_output(["adb", *args], timeout=45)


def read_exact(connection, count):
    data = bytearray()
    while len(data) < count:
        part = connection.recv(count - len(data))
        if not part:
            raise EOFError("Window observer closed during a snapshot")
        data.extend(part)
    return bytes(data)


@contextmanager
def observe_windows():
    """Keep the fixture alive for one scenario, independently of app restarts."""
    global reader
    name = "mm-tv-" + uuid.uuid4().hex
    port = int(adb("forward", "tcp:0", "localabstract:" + name))
    try:
        observer = subprocess.Popen(["adb", "shell", "am", "instrument", "-w", "-r", "-e", "reader", name,
                                     "dev.mediamanager.tv.fixtures/.ReadWindow"],
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        try:
            # ADB accepts the TCP connection even before the device socket exists.
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if observer.poll() is not None:
                    raise RuntimeError(observer.communicate()[0])
                with socket.create_connection(("127.0.0.1", port), timeout=2) as connection:
                    try:
                        ready = connection.recv(1)
                    except ConnectionResetError:
                        ready = b""
                    if ready:
                        assert ready == b"\x01", ready
                        connection.settimeout(45)
                        reader = connection
                        yield
                        break
                time.sleep(0.1)
            else:
                raise TimeoutError("Window observer did not start")
        finally:
            reader = None
            try:
                result = observer.communicate(timeout=6)[0]
            except subprocess.TimeoutExpired:
                observer.kill()
                observer.communicate()
                adb("shell", "am", "force-stop", "dev.mediamanager.tv.fixtures")
                raise
        assert observer.returncode == 0 and b"INSTRUMENTATION_CODE: -1" in result, result
    finally:
        adb("forward", "--remove", f"tcp:{port}")


def hierarchy(settled_gallery=False):
    if reader is not None:
        reader.sendall(bytes([int(settled_gallery)]))
        size = int.from_bytes(read_exact(reader, 4), "big")
        assert 0 < size <= 4 * 1024 * 1024, size
        xml = read_exact(reader, size)
    else:
        flags = ["-e", "gallery", "true"] if settled_gallery else []
        result = adb("shell", "am", "instrument", "-w", "-r", *flags, "dev.mediamanager.tv.fixtures/.ReadWindow")
        match = re.search(rb"^INSTRUMENTATION_RESULT: window=(<hierarchy\b.*?>)\s*^INSTRUMENTATION_CODE:", result, re.M | re.S)
        assert match and b"INSTRUMENTATION_CODE: -1" in result, result
        xml = match[1].strip()
    (out / "window.xml").write_bytes(xml)
    return ET.fromstring(xml)


def window(settled_gallery=False):
    return list(hierarchy(settled_gallery).iter("node"))


def focused(snapshot=None):
    nodes = window() if snapshot is None else snapshot.iter("node")
    labels = [node.get("content-desc") or node.get("text") or "" for node in nodes if node.get("focused") == "true"]
    return next((label for label in labels if label), "")


def wait_focus(pattern, *, keyboard_closed=False):
    finish = time.monotonic() + 40
    while time.monotonic() < finish:
        snapshot = hierarchy()
        value = focused(snapshot)
        if re.fullmatch(pattern, value) and (not keyboard_closed or snapshot.get("keyboard") == "false"):
            return value
    raise AssertionError(f"Expected focus on {pattern}, found {value}, keyboard={snapshot.get('keyboard')}")


def remote(key):
    adb("shell", "input", "keyevent", "KEYCODE_" + key)


def control_label(node):
    return node.get("content-desc") or node.get("text") or " ".join(
        child.get("text") for child in node.iter("node") if child.get("text"))


def navigation_icon(label, name):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        node = next((n for n in window() if n.get("content-desc") == label and n.get("focusable") == "true"), None)
        if node is not None:
            left, top, right, bottom = map(int, re.findall(r"-?\d+", node.get("bounds")))
            if right > left and bottom > top:
                break
        time.sleep(0.1)
    else:
        raise AssertionError((label, node.attrib if node is not None else "missing"))
    assert right > left and abs((right - left) - (bottom - top)) <= 2, node.attrib
    assert not any(child.get("text") for child in node.iter("node")), node.attrib
    data = adb("exec-out", "screencap", "-p")
    (out / (name + ".png")).write_bytes(data)
    if label == "Back":
        with Image.open(io.BytesIO(data)) as image:
            assert right < image.width / 2 and bottom < image.height / 3, node.attrib
    return data


def check_home_rail():
    heights = {}
    for node in window():
        label = node.get("content-desc")
        if label in ("Home", "Customize home") and node.get("focusable") == "true":
            _, top, _, bottom = map(int, re.findall(r"-?\d+", node.get("bounds")))
            heights[label] = bottom - top
    assert heights["Home"] > 0 and abs(heights["Home"] - heights["Customize home"]) <= 2, heights


def select_button(pattern, activate=True, scroll=False):
    """Follow rendered rows with the D-pad and select only after observing input focus."""
    deadline = time.monotonic() + 30
    attempted = set()
    closing_keyboard = False
    while time.monotonic() < deadline:
        snapshot = hierarchy()
        controls = [node for node in snapshot.iter("node") if node.get("focusable") == "true"]
        # A one-item rail inherits the same text as its button in the accessibility tree.
        target = next((node for node in controls if node.get("class") not in ("android.widget.ScrollView", "android.widget.HorizontalScrollView")
                       and re.fullmatch(pattern, control_label(node))), None)
        # A WebView can also report its internal document focus alongside the focused native control.
        active = [node for node in controls if node.get("focused") == "true"]
        current = next((node for node in active if node.get("class") != "android.webkit.WebView"),
                       active[0] if active else None)
        # A visible TV IME owns the D-pad even while the app still reports
        # the editor as focused. Back must never leak to the form underneath.
        if snapshot.get("keyboard") == "true":
            if closing_keyboard:
                continue
            if current is not None and current is not target and current.get("class") == "android.widget.EditText":
                remote("BACK")
                closing_keyboard = True
                continue
        closing_keyboard = False
        # Fabric can publish focus one frame before the row has screen bounds.
        # A zero rectangle would send the remote down when the header is above.
        if current is not None and current.get("bounds") == "[0,0][0,0]":
            continue
        if target is not None and target.get("bounds") == "[0,0][0,0]":
            continue
        if target is None:
            if scroll:
                remote("DPAD_UP" if scroll == "up" else "DPAD_DOWN")
            continue
        if current is target:
            if activate:
                remote("DPAD_CENTER")
            return
        if current is None:
            if "entry" not in attempted:
                attempted.add("entry")
                remote("DPAD_DOWN")
            continue
        left, top, right, bottom = map(int, re.findall(r"-?\d+", current.get("bounds")))
        x1, y1, x2, y2 = map(int, re.findall(r"-?\d+", target.get("bounds")))
        directions = []
        if y1 >= bottom:
            directions.append("DOWN")
        if y2 <= top:
            directions.append("UP")
        if x1 + x2 != left + right:
            directions.append("RIGHT" if x1 + x2 > left + right else "LEFT")
        for direction in directions:
            # A focused review scrolls its cards before focus can leave it.
            # The viewport and label stay fixed. Only retry a direction when
            # the visible contents actually moved within that viewport.
            positions = tuple(node.get("bounds") for node in current.iter("node")) \
                if current.get("class") == "android.widget.ScrollView" else ()
            # Up can move a text caret to the beginning before leaving the
            # field. A changed selection is progress even at identical bounds.
            if current.get("class") == "android.widget.EditText" and direction in ("UP", "DOWN"):
                positions = (current.get("selection-start"), current.get("selection-end"))
            step = (control_label(current), current.get("bounds"), positions, direction)
            if step not in attempted:
                attempted.add(step)
                remote("DPAD_" + direction)
                break
        else:
            raise AssertionError(f"No D-pad route from {control_label(current)} to {pattern}: {attempted}")
    raise AssertionError(f"Could not focus {pattern}; available controls: {[control_label(node) for node in controls]}")


def wait_input(label, expected, *, above_keyboard=False):
    deadline = time.monotonic() + 5
    observed = None
    while time.monotonic() < deadline:
        snapshot = hierarchy()
        top = snapshot.get("keyboard-top")
        for node in snapshot.iter("node"):
            if node.get("content-desc") != label or node.get("class") != "android.widget.EditText":
                continue
            actual = node.get("text", "")
            observed = (len(actual), node.get("bounds"), top)
            if actual != expected:
                continue
            if above_keyboard and top and int(re.findall(r"-?\d+", node.get("bounds"))[-1]) > int(top):
                continue
            return
    raise AssertionError(f"Expected {len(expected)} characters in {label}, observed (length, bounds, keyboard top) {observed}")


def wait_secret(label, length, *, keyboard_open=False):
    deadline = time.monotonic() + 8
    bounds = None
    acknowledged = False
    while time.monotonic() < deadline:
        snapshot = hierarchy()
        keyboard_top = snapshot.get("keyboard-top")
        if keyboard_open and snapshot.get("keyboard") != "true":
            continue
        for node in snapshot.iter("node"):
            if node.get("content-desc") != label or node.get("focused") != "true":
                continue
            bounds = node.get("bounds")
            bottom = int(re.findall(r"-?\d+", bounds)[-1])
            acknowledged = node.get("secret-length") == str(length)
            if acknowledged and (not keyboard_top or bottom <= int(keyboard_top)):
                return
    raise AssertionError(f"The secure {label} editor must remain visible and acknowledge the hardware input. "
                         f"Bounds {bounds}, keyboard top {keyboard_top}, acknowledged {acknowledged}")


def enter_credential(label, credential):
    wait_focus(label)
    if label == "Password":
        # Next can focus the new editor while the previous IME is closing.
        # Check the blank editor, then the first key and the remaining burst.
        wait_secret(label, 0, keyboard_open=True)
        adb("shell", "input", "text", credential[0])
        wait_secret(label, 1)
        if len(credential) > 1:
            adb("shell", "input", "text", credential[1:])
            wait_secret(label, len(credential))
    else:
        adb("shell", "input", "text", credential)
        wait_input(label, credential, above_keyboard=True)


def wait_text(pattern, timeout=20):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        labels = [node.get("text") or node.get("content-desc") or "" for node in window()]
        for label in labels:
            if re.fullmatch(pattern, label):
                return label
    raise AssertionError(f"Expected {pattern}, found {list(filter(None, labels))}")


def wait_button(pattern, present=True, timeout=10):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        controls = [control_label(node) for node in window() if node.get("focusable") == "true"]
        if controls and any(re.fullmatch(pattern, label) for label in controls) == present:
            return
    raise AssertionError(f"Expected {pattern} present={present}, found {controls}")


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


def wait_seek_thumbnail(name):
    # The paused main picture is lime. Only a separately decoded frame from
    # the second half of the video can paint a magenta rectangle above Seek.
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        data = adb("exec-out", "screencap", "-p")
        (out / (name + ".png")).write_bytes(data)
        with Image.open(io.BytesIO(data)).convert("RGB") as image:
            sample = image.resize((320, 180))
        red, green, blue = sample.getpixel((80, 90))
        area = sum(1 for x in range(110, 211) for y in range(22, 158)
                   for r, g, b in [sample.getpixel((x, y))] if r > 200 and g < 45 and b > 200)
        if red < 30 and green > 220 and blue < 30 and 48 <= area < 4000:
            return
        time.sleep(0.25)
    raise AssertionError(f"{name} missing magenta seek thumbnail over lime main frame, area={area}")


def press_track(name):
    remote("DPAD_CENTER")
    wait_checked_track(re.escape(name))


def wait_checked_track(pattern):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        if any(re.fullmatch(pattern, control_label(node)) and node.get("checked") == "true" for node in window()):
            return
    raise AssertionError(f"{pattern} was not selected")


def track_below(pattern):
    remote("DPAD_DOWN")
    return wait_focus(pattern)


def focus_tracks_from_play():
    remote("DPAD_UP")
    wait_focus("Seek.*")
    track_below("Play")
    select_button("Audio and subtitles", activate=False)


def focus_forward_from_tracks():
    remote("DPAD_UP")
    wait_focus("Seek.*")
    track_below("Play")
    remote("DPAD_LEFT")
    wait_focus("Back 5 s")
    remote("DPAD_RIGHT")
    wait_focus("Play")
    remote("DPAD_RIGHT")
    wait_focus("Forward 5 s")


def check_video_controls():
    nodes = window()

    def bounds(pattern):
        matches = [node for node in nodes if node.get("focusable") == "true" and re.fullmatch(pattern, control_label(node))]
        assert len(matches) == 1, (pattern, len(matches))
        return list(map(int, re.findall(r"-?\d+", matches[0].get("bounds"))))

    play, tracks, seek = bounds("Play"), bounds("Audio and subtitles"), bounds("Seek.*")
    assert abs(play[1] - tracks[1]) <= 2 and seek[3] < play[1], (play, tracks, seek)
    with Image.open(io.BytesIO(navigation_icon("Play", "network-transport"))) as image:
        assert play[2] < image.width / 2 < tracks[0], (play, tracks)
        # Green is absent from the magenta fixture except for the white outline and glyphs.
        x = (play[0] + play[2]) // 2
        ring = image.crop((x - 3, play[3], x + 3, play[3] + 14))
        assert ring.getchannel("G").getextrema()[1] > 220, "Bottom of play focus ring clipped"


def wait_transport(label, focus):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        nodes = window()
        active = next((node.get("content-desc") for node in nodes if node.get("focused") == "true"), None)
        if active == focus and any(node.get("content-desc") == label for node in nodes):
            return
    labels = [node.get("content-desc") or node.get("text") for node in nodes]
    raise AssertionError(f"Expected {label} with focus on {focus}, found focus on {active} in {list(filter(None, labels))}")


def check_thumbnail(index, centered=False):
    label = f"Photo {index:03d}.png"
    density = int(re.findall(rb"density:\s*(\d+)", adb("shell", "wm", "density"))[-1]) / 160
    nodes = window(settled_gallery=True)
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
            # Accessibility bounds include the focus transform, but exclude the 4 dp gap and 2 dp outline.
            def focus_edge(edge, outward, scale):
                middle = edge + outward * 5 * density * scale
                return any(min(image.getpixel((px, y))) >= 245
                           for px in range(round(middle) - 2, round(middle) + 2)
                           if 0 <= px < image.width and abs(px + 0.5 - middle) <= 1.5)
            assert focus_edge(left, -1, 1.035) and focus_edge(right, 1, 1.035), f"{label} lost its focus ring"
            assert not (focus_edge(other_left, -1, 1) or focus_edge(other_right, 1, 1)), f"{label} left a focus ring on its neighbor"
            for edge, side in ((left, -1), (right, 1)):
                assert max(image.getpixel((edge + side * round(2 * density), y))) < 80, f"{label} lost its outline offset"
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


def check_media_storage(phase):
    result = adb("shell", "am", "instrument", "-w", "-r", "-e", "phase", phase,
                 "dev.mediamanager.tv.fixtures/.CheckMediaStorage")
    (out / f"storage-{phase}.log").write_bytes(result)
    assert b"INSTRUMENTATION_CODE: -1" in result and f"Verified media {phase} cache eviction".encode() in result, result


def clear_application_cache():
    # Android TV can leave the shell cache-only observer waiting indefinitely.
    # Use the per-app Settings action and check its measured size on both sides.
    check_media_storage("before")
    launch = adb("shell", "am", "start", "-W", "-a", "android.settings.APPLICATION_DETAILS_SETTINGS",
                 "-d", "package:" + package).decode()
    assert "Status: ok" in launch, launch

    def labels(node):
        return [" ".join(value.split()) for child in node.iter("node")
                for value in (child.get("text"), child.get("content-desc")) if value]

    def settings():
        snapshot = hierarchy(settled_gallery=True)
        assert snapshot.get("package") in {"com.android.tv.settings", "com.google.android.tv.settings",
                                            "com.android.settings"}, snapshot.get("package")
        return snapshot

    def selection(snapshot):
        return [label for row in snapshot.iter("node") if row.get("focused") == "true" for label in labels(row)]

    def size(snapshot):
        # A disabled zero-size preference can lose focus. Match its own
        # summary, never the storage, data or app size from another row.
        for node in reversed(list(snapshot.iter("node"))):
            fields = labels(node)
            if "Clear cache" not in fields or "Clear data" in fields:
                continue
            amounts = {field for field in fields if re.fullmatch(r"[\d,.]+\s*[kMGT]?B", field, re.I)}
            if len(amounts) == 1:
                return amounts.pop()
        return None

    snapshot = settings()
    assert any(label in {"MediaManager", package} for label in labels(snapshot)), labels(snapshot)
    for _ in range(16):
        if "Clear cache" in selection(snapshot):
            break
        remote("DPAD_DOWN")
        snapshot = settings()
    else:
        raise AssertionError(f"Could not focus Clear cache in {labels(snapshot)}")
    before = size(snapshot)
    assert before and re.search(r"[1-9]", before), labels(snapshot)
    (out / "cache-before.xml").write_bytes(ET.tostring(snapshot))
    (out / "cache-before.png").write_bytes(adb("exec-out", "screencap", "-p"))
    remote("DPAD_CENTER")
    confirmation = settings()
    assert {"Clear cache", "OK", "Cancel"} <= set(labels(confirmation)), labels(confirmation)
    if "Cancel" in selection(confirmation):
        remote("DPAD_UP")
        confirmation = settings()
    assert "OK" in selection(confirmation) and "Clear cache" in labels(confirmation), labels(confirmation)
    remote("DPAD_CENTER")
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline:
        snapshot = settings()
        after = size(snapshot)
        # Settings includes non-media allocations. Verify the actual gallery
        # directories are empty and the private movie still matches the source.
        if after and after != before and "Cancel" not in labels(snapshot):
            (out / "cache-after.xml").write_bytes(ET.tostring(snapshot))
            (out / "cache-after.png").write_bytes(adb("exec-out", "screencap", "-p"))
            print("Cleared TV application cache", before, "to", after, flush=True)
            remote("HOME")
            check_media_storage("after")
            return
    raise AssertionError(f"Cache size did not change from {before} in {labels(snapshot)}")


def reopen_library(*, clear_cache=False):
    adb("shell", "am", "force-stop", package)
    if clear_cache:
        clear_application_cache()
    # The stock TV launcher can put its first-run shop dialog above the
    # next activity during a cold launch. Close it only while our app is
    # stopped. Never relaunch after a crash or dismiss an in-app dialog.
    launcher = hierarchy()
    if launcher.get("package") == "com.google.android.tvlauncher":
        actions = {control_label(node) for node in launcher.iter("node") if node.get("focusable") == "true"}
        if {"Go to Shop", "Dismiss"} <= actions:
            remote("BACK")
            wait_button("Go to Shop", present=False)
    launch = adb("shell", "am", "start", "-W", "-n", package + "/.MainActivity").decode()
    assert "Status: ok" in launch, launch
    print(launch, flush=True)
    return launch


def open_saved_library():
    reopen_library()
    wait_focus("Network television")


def cycle_foreground(*, resume_after=0):
    # Keep the process and JS queue alive, but let Android destroy the
    # SurfaceView. A launcher window can appear before onStop completes.
    pid = adb("shell", "pidof", "-s", package).strip()
    remote("HOME")
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        activity = adb("shell", "dumpsys", "activity", "-a", "-p", package, "activities")
        if re.search(rb"\b(?:mState|state)=STOPPED\b", activity):
            break
        time.sleep(0.25)
    else:
        raise AssertionError("Android did not stop the playback activity")
    if resume_after:
        assert time.monotonic() < resume_after, "The signed input expired before the activity was stopped"
        time.sleep(max(0, resume_after - time.monotonic() + 1))
    launch = adb("shell", "am", "start", "-W", "--activity-reorder-to-front", "-n", package + "/.MainActivity")
    assert b"Status: ok" in launch, launch
    assert adb("shell", "pidof", "-s", package).strip() == pid, "The TV app restarted"


def receiver_text(value):
    select_button("Text to send", activate=False, scroll=True)
    wait_button("Send text", present=False)
    # D-pad navigation can focus an Android TV EditText without opening
    # its keyboard. Select it once unless the IME is already visible.
    snapshot = hierarchy()
    assert focused(snapshot) == "Text to send"
    if snapshot.get("keyboard") != "true":
        remote("DPAD_CENTER")
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        snapshot = hierarchy()
        if focused(snapshot) == "Text to send" and snapshot.get("keyboard") == "true":
            break
    else:
        raise AssertionError("The remote text editor did not open its keyboard")
    # Verify each burst in full, including its position in the draft.
    for offset in range(0, len(value), 64):
        adb("shell", "input", "text", value[offset:offset + 64].replace(" ", "%s"))
        wait_input("Text to send", value[:offset + 64], above_keyboard=True)


def receiver_remote(playing):
    select_button("Remote control", scroll=True)
    key = "Select" if playing else "Up"
    select_button(key, scroll=True)
    wait_focus(key)
    wait_button("TV guide", present=False)
    if playing:
        select_button("Toggle fullscreen", scroll=True)
        wait_focus("Toggle fullscreen")
    else:
        wait_button("Toggle fullscreen", present=False)
        # A long draft must stay intact for correction, never send a truncated prefix.
        receiver_text("".join(f"{index:04d}" for index in range(128)) + "x")
        remote("ENTER")
        wait_focus("Clear", keyboard_closed=True)
        wait_button("Send text", present=False)
        remote("DPAD_CENTER")
        wait_focus("Remote control")
        receiver_text("discard")
        select_button("Remote control", scroll="up")
        wait_button("Text to send", present=False)
        select_button("Remote control")
        receiver_text("background")
        cycle_foreground()
        wait_button("Remote control")
        wait_button("Text to send", present=False)
        select_button("Remote control")
    receiver_text("tv moon" if playing else "oak")
    # Completing the keyboard only moves focus. The button performs the request.
    remote("ENTER")
    wait_focus("Send text", keyboard_closed=True)
    remote("DPAD_CENTER")
    wait_focus("Remote control")
    if playing:
        remote("DPAD_CENTER")
        wait_button("Text to send", present=False)
    else:
        select_button("Refresh devices", activate=False, scroll="up")
        wait_text(r"Could not send this request\. Check the device and try again\.")
        # Leave a draft open while playback starts and replaces the receiver revision.
        receiver_text("stale")


def test_network_library():
    address = sys.argv[2]

    def request_code(username):
        select_button("Set up or recover access", scroll=True)
        wait_text("Account recovery")
        wait_text(re.escape("Television · " + address))
        select_button("Username", activate=False, scroll=True)
        adb("shell", "input", "text", username)
        wait_input("Username", username)
        remote("ENTER")

    def enter_code(code):
        select_button("Recovery code", activate=False, scroll=True)
        wait_secret("Recovery code", 0)
        for position, digit in enumerate(code, 1):
            remote(digit)
            wait_secret("Recovery code", position)
        remote("ENTER")

    reopen_library()
    select_button("Media library")
    select_button("Sign in to MediaManager Server")
    wait_focus("Back")
    remote("DPAD_DOWN")
    wait_focus("Server URL")
    adb("shell", "input", "text", address)
    wait_input("Server URL", address)
    remote("ENTER")
    wait_focus("Username")
    request_code("viewer")
    enter_code("123456")
    wait_text(r"(?s).*rejected or expired.*")
    select_button("Recovery code", activate=False, scroll=True)
    wait_secret("Recovery code", 0)
    select_button("Cancel", scroll=True)
    request_code("directory")
    wait_text(r"(?s).*accounts\.example\.test.*")
    select_button("Open in browser", activate=False, scroll=True)
    select_button("Done", scroll=True)
    request_code("viewer")
    new_password = "69380527"
    enter_code(new_password)
    wait_text("Password reset")
    wait_text(r"viewer\s+Sign in with the code you entered and change your password\.")
    assert not any(new_password in control_label(node) for node in window())
    select_button("Done", scroll=True)
    select_button("Server URL", activate=False)
    wait_input("Server URL", address)
    remote("ENTER")
    for label, credential in [("Username", "viewer"), ("Password", new_password)]:
        enter_credential(label, credential)
        if label == "Username":
            remote("DEL")
            wait_input(label, credential[:-1])
            adb("shell", "input", "text", credential[-1])
            wait_input(label, credential)
        remote("ENTER")
    wait_focus("Network television")
    check_home_rail()
    remote("DPAD_CENTER")
    wait_focus("Resume playback · 0:32")
    navigation_icon("Back", "library-detail-navigation")
    navigation_icon("Start over", "library-start-over")
    select_button("Play on another device", scroll=True)
    wait_text("Lounge screen · Projector")
    assert not any("Private screen" in control_label(node) for node in window())
    select_button("Show details on device", scroll=True)
    wait_text(r"Request sent to Lounge screen\.")
    receiver_remote(playing=False)
    select_button("Resume at 0:32", scroll="up")
    wait_text("Network television · 0:32 / 1:00")
    wait_button("Show details on device", present=False)
    wait_button("Text to send", present=False)
    receiver_remote(playing=True)
    select_button("Play next", scroll="up")
    select_button("Pause", scroll=True)
    wait_button("Resume")
    # Android exposes only the visible rows of the device panel. Bring
    # the queue and its mode controls into view before reading the index.
    select_button("Repeat off", activate=False, scroll=True)
    wait_text("Play queue · 1 / 2")
    remote("DPAD_CENTER")
    wait_button("Repeat all")
    select_button("Play queue", scroll=True)
    select_button("Play · Queue item 2 · Network television", scroll=True)
    wait_button("Play · Now playing · Queue item 2 · Network television")
    select_button("Move up · Now playing · Queue item 2 · Network television")
    wait_button("Play · Queue item 2 · Network television")
    select_button("Remove from queue · Queue item 2 · Network television")
    wait_focus("Play queue")
    wait_button("Remove from queue · Queue item 2 · Network television", present=False)
    select_button("Play queue", scroll="up")
    select_button("Stop", scroll="up")
    wait_button("Stop", present=False)
    wait_button("Play next", present=False)
    remote("BACK")
    wait_focus("Play on another device")
    select_button("Ocean stories", scroll=True)
    select_button("Distant coast", activate=False, scroll=True)
    remote("BACK")
    select_button("Harbor Films", scroll=True)
    select_button("Harbor lights", activate=False, scroll=True)
    remote("BACK")
    select_button("Festival preview", activate=False, scroll=True)
    select_button("Resume playback · 0:32", scroll="up")
    wait_text(r"The media request failed \(HTTP 403\)\.")
    wait_button("Try server transcode", present=False)
    select_button("Retry")
    wait_focus("Pause")
    wait_pixel("network-resume", (255, 0, 254))
    remote("MEDIA_PAUSE")
    wait_focus("Play")
    check_video_controls()
    navigation_icon("Audio and subtitles", "network-panel-icons")
    select_button("Audio and subtitles")
    wait_focus("Close")
    panel = navigation_icon("Close", "track-panel-navigation")
    # This fixture is solid magenta. A second focus ring or transport text
    # showing through the scrim adds green to the uncovered half of the video.
    with Image.open(io.BytesIO(panel)) as image:
        controls = image.crop((image.width // 16, image.height // 2, image.width * 3 // 8, image.height * 15 // 16))
        assert controls.getchannel("G").getextrema()[1] < 30, "Player controls visible under the track panel"
    track_below("Main · English")
    press_track(track_below("Commentary · French"))
    press_track(track_below("Off"))
    select_button(r"Audio delay \(ms\) · \+10 ms", scroll=True)
    wait_input("Audio delay (ms)", "10")
    select_button(r"Subtitle delay \(ms\) · -10 ms", scroll=True)
    wait_input("Subtitle delay (ms)", "-10")
    remote("BACK")
    wait_focus("Audio and subtitles")
    select_button("Playback settings")
    wait_focus("Close")
    select_button("Player volume −5%")
    wait_text("95%")
    select_button("Mute")
    wait_button("Unmute")
    select_button(r"1\.5×", activate=False, scroll=True)
    press_track("1.5×")
    remote("BACK")
    wait_focus("Playback settings")
    select_button("Quality")
    select_button("360p · 720 kbps")
    wait_pixel("network-transcode", (255, 255, 0))
    wait_focus("Play")
    select_button("Quality")
    select_button("180p.*320 kbps.*")
    wait_pixel("network-rendition", (0, 255, 255))
    wait_button("Play")
    select_button("Quality")
    select_button("Original")
    wait_pixel("network-original", (255, 0, 254))
    wait_focus("Play")
    select_button("Playback settings")
    wait_text("95%")
    wait_button("Unmute")
    select_button(r"1\.5×", activate=False, scroll=True)
    assert any(node.get("content-desc") == "1.5×" and node.get("checked") == "true" for node in window())
    select_button(r"1\.0×", activate=False)
    press_track("1.0×")
    select_button("Unmute")
    wait_button("Mute")
    remote("BACK")
    wait_focus("Playback settings")
    select_button("Audio and subtitles")
    for kind, value in [("Audio", "10"), ("Subtitle", "-10")]:
        select_button(kind + r" delay \(ms\) · Reset to zero", activate=False, scroll=True)
        wait_input(kind + " delay (ms)", value)
        remote("DPAD_CENTER")
        wait_input(kind + " delay (ms)", "0")
    remote("BACK")
    wait_focus("Audio and subtitles")
    select_button("Danmaku")
    select_button("Show danmaku")
    select_button("Open comment XML")
    select_button("Comment XML address")
    adb("shell", "input", "text", address + "/comments.xml")
    wait_input("Comment XML address", address + "/comments.xml")
    remote("ENTER")
    wait_input("Comment XML address", address + "/comments.xml")
    select_button("Load XML address")
    wait_text("17 comments")
    navigation_icon("Back", "comment-xml-navigation")
    select_button("Back")
    wait_focus("Open comment XML")
    select_button("Close")
    wait_focus("Danmaku")
    remote("BACK")
    wait_focus(r"Resume playback · 0:3\d")
    select_button("Add to collection", scroll=True)
    select_button("Coastlines")
    wait_text(r"Added to collection\.\s+Coastlines")
    remote("BACK")
    wait_button("Add to collection")
    select_button("Edit metadata", scroll=True)
    select_button("Original title", activate=False, scroll=True)
    adb("shell", "input", "text", "Seaside")
    wait_input("Original title", "Seaside", above_keyboard=True)
    wait_focus("Original title")
    select_button("Title", activate=False, scroll="up")
    wait_focus("Title")
    select_button("Metadata settings", scroll="up")
    select_button("Lock metadata", scroll=True)
    wait_text("Review changes")
    select_button("Apply to this section", scroll=True)
    wait_text(r"Section saved\. Other changes are still pending\.")
    wait_focus("Original title")
    wait_button("Apply changes", present=False)
    wait_button("Apply to this section", present=False)
    remote("BACK")
    wait_focus("Continue editing")
    remote("DPAD_CENTER")
    wait_text("Review changes")
    remote("BACK")
    wait_focus("Continue editing")
    remote("DPAD_DOWN")
    wait_focus("Apply changes")
    remote("DPAD_CENTER")
    wait_focus(r"Resume playback · 0:3\d")
    select_button("Save offline")
    wait_button("Play offline", timeout=60)
    reopen_library(clear_cache=True)
    wait_focus("Network television")
    select_button("Downloads")
    select_button("Play offline")
    wait_pixel("offline-resume", (255, 0, 254))
    remote("MEDIA_PAUSE")
    wait_button("Play")
    select_button("Back 10 s")
    wait_text(r"0:2\d")
    select_button("Back 10 s")
    wait_text(r"0:1\d")
    wait_pixel("offline-paused-seek", (0, 255, 0))
    # Force-stop directly on the paused picture. Back would flush the clock
    # and conceal the missing bookmark on process loss.
    open_saved_library()
    select_button("Downloads")
    select_button("Play offline")
    wait_text(r"0:1\d")
    wait_pixel("offline-paused-restart", (0, 255, 0))
    remote("BACK")
    wait_button("Play offline")
    select_button("Remove download")
    wait_focus("Keep download")
    remote("DPAD_DOWN")
    wait_focus("Remove download")
    remote("DPAD_CENTER")
    wait_text(r"No downloads for this account\.")
    reopen_library()
    wait_focus("Network television")
    select_button("Library")
    select_button("Collections")
    select_button("Coastlines")
    select_button("Remove from collection")
    wait_text(r"Remove this item from the collection\? It will stay in the library\.")
    select_button("Cancel")
    select_button("Remove from collection")
    select_button("Remove")
    wait_text(r"No items in this collection are visible\.")
    select_button("Delete collection")
    wait_focus("Cancel")
    remote("BACK")
    wait_text(r"No items in this collection are visible\.")
    select_button("Delete collection")
    wait_focus("Cancel")
    select_button("Delete")
    wait_text(r"No collections yet\.")
    open_saved_library()
    select_button("Library")
    select_button("Your playlists")
    select_button("Double bill")
    select_button("Playlist settings")
    select_button("Everyone on this server can view")
    select_button("Taylor · Can edit")
    select_button("Save")
    wait_text("Review sharing changes")
    remote("BACK")
    wait_text("Playlist settings")
    remote("BACK")
    wait_text(r"Discard your changes\?")
    wait_focus("Cancel")
    remote("BACK")
    select_button("Save")
    wait_text("Taylor · Default → Can edit")
    select_button("Cancel")
    select_button("Save")
    wait_text("Taylor · Default → Can edit")
    select_button("Save")
    wait_text(r"Playlist settings saved\.")
    remote("BACK")
    select_button("Matinee")
    wait_button("Playlist settings", present=False)
    select_button("Play on another device · 2 · Sunset")
    wait_text("Lounge screen · Projector")
    select_button("Play from here", scroll=True)
    select_button("Repeat off", activate=False, scroll=True)
    wait_text("Play queue · 2 / 2")
    select_button("Stop")
    wait_button("Stop", present=False)
    remote("BACK")
    select_button("Play from here · 1 · Hillside")
    wait_focus("Pause")
    wait_pixel("playlist-opening", (0, 255, 0))
    # Keep the transport visible during accessibility snapshots and verify
    # each directional step before activating a different queue entry.
    remote("MEDIA_PAUSE")
    wait_focus("Play")
    remote("MEDIA_PREVIOUS")
    wait_focus("Play")
    remote("DPAD_RIGHT")
    wait_focus("Forward 30 s")
    remote("DPAD_RIGHT")
    wait_focus("Next video in playlist")
    remote("DPAD_CENTER")
    wait_focus("Pause")
    wait_pixel("playlist-resume", (255, 0, 254))
    # Keep the last transport on screen while traversing its accessible
    # buttons. On a busy emulator a screenshot can outlast the idle timeout.
    remote("MEDIA_PAUSE")
    wait_focus("Play")
    wait_button("Next video in playlist", present=False)
    for key, color, has_next in (("MEDIA_PREVIOUS", (0, 255, 0), True), ("MEDIA_NEXT", (255, 0, 254), False)):
        remote(key)
        wait_focus("Pause")
        wait_pixel("playlist-" + key.lower(), color)
        remote("MEDIA_PAUSE")
        wait_focus("Play")
        wait_button("Next video in playlist", present=has_next)
    remote("MEDIA_NEXT")
    wait_focus("Play")
    remote("BACK")
    wait_button("Add to collection")
    reopen_library()
    wait_focus("Network television")


def visible_comment(name, rgb, present=True, horizontal=(0.25, 0.75), timeout=8, controls=True):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        image = Image.open(io.BytesIO(adb("exec-out", "screencap", "-p"))).convert("RGB")
        height = image.height // 6
        top = height if controls and present else 0
        band = image.crop((int(image.width * horizontal[0]), top, int(image.width * horizontal[1]), height * (2 if controls else 1)))
        ink = sum(all(abs(a - b) < 35 for a, b in zip(pixel, rgb)) for pixel in band.getdata())
        if (ink >= 20) == present:
            image.save(out / (name + ".png"))
            return
        time.sleep(0.1)
    image.save(out / (name + "-mismatch.png"))
    window()
    raise AssertionError(f"{name}: expected {rgb} present={present}, found {ink} pixels")


def local_comments():
    red, cyan = (255, 0, 0), (0, 255, 255)
    visible_comment("comments-default-off", red, False)
    select_button("Danmaku")
    select_button("Show danmaku")
    wait_text("17 comments")
    select_button("Close")
    wait_focus("Danmaku")
    visible_comment("comments-paused", red)
    visible_comment("comments-clear-of-header", red, False, controls=False)
    select_button("Foreground mask · Off")
    select_button("Mobile samples per second.*", activate=False, scroll=True)
    remote("DPAD_RIGHT")
    wait_focus("Mobile samples per second · 8.*")
    remote("DPAD_LEFT")
    wait_focus("Mobile samples per second · 7.*")
    select_button("Apply foreground mask", scroll=True)
    wait_button("Foreground mask · On", timeout=40)
    visible_comment("comments-mask-paused", red, timeout=40)
    # Force fixed comments through the native renderer even with controls visible.
    select_button("Foreground mask · On")
    select_button("Suspend masking while controls are visible")
    select_button("Exclude fixed comments from masking")
    select_button("Close")
    wait_focus("Foreground mask · On")
    visible_comment("comments-mask-native", red, timeout=40)
    for _ in range(6):
        select_button("Forward 5 s")
    wait_text(r"0:3\d")
    visible_comment("comments-after-seek", cyan)
    for _ in range(6):
        select_button("Back 5 s")
    wait_text(r"0:0\d")
    visible_comment("comments-after-rewind", red)
    select_button("Foreground mask · On")
    select_button("Suspend masking while controls are visible")
    select_button("Exclude fixed comments from masking")
    select_button("Off")
    wait_button("Foreground mask · Off")
    select_button("Back 5 s")
    wait_text("0:00")
    remote("MEDIA_PLAY")
    visible_comment("scrolling-right", (255, 255, 0), horizontal=(0.75, 1))
    visible_comment("scrolling-left", (255, 255, 0), horizontal=(0, 0.25), controls=False)
    remote("MEDIA_PAUSE")
    wait_button("Play")
    # The eight-second crawl can reach the left quarter after the five-second mark.
    for _ in range(2):
        select_button("Back 5 s")
    wait_text("0:00")
    select_button("Danmaku")
    select_button("Comment filters")
    select_button("Comments later")
    wait_input("Comment delay (seconds)", "0.5")
    select_button("Comments earlier")
    wait_input("Comment delay (seconds)", "0.0")
    select_button("Position", scroll=True)
    select_button("Top", scroll=True)
    select_button("Add filter", scroll=True)
    wait_text("2 comments")
    select_button("Back")
    wait_focus("Comment filters")
    select_button("Show danmaku", activate=False)
    remote("DPAD_UP")
    wait_focus("Close")
    remote("DPAD_CENTER")
    wait_focus("Danmaku")
    wait_button("Play")
    visible_comment("comments-top-filtered", red, False)
    select_button("Danmaku")
    select_button("Show danmaku")
    select_button("Close")
    wait_focus("Danmaku")
    visible_comment("comments-disabled", red, False)
    select_button("Play", activate=False)


def test_music():
    open_saved_library()
    select_button("Music")
    select_button("Genres")
    select_button("Chamber music")
    wait_button("Coda · Studio Quartet · Two rooms · .*")
    wait_button("Prelude · .*", present=False)
    select_button("Artists")
    select_button("Studio Quartet")
    select_button("Two rooms · Studio Quartet")
    wait_text("Disc 2")
    select_button("Play album")
    wait_text(r"Coda · Studio Quartet")
    wait_button(r"Queue \(2\)")
    wait_text(r"(?:0:(?:0[1-9]|[1-5]\d)|1:[0-5]\d) / 2:00")
    select_button("Pause")
    wait_transport("Play", "Play")
    remote("MEDIA_NEXT")
    wait_transport("Play", "Play")
    select_button("Minimize player")
    wait_button("Coda")
    wait_button("Seek.*", present=False)
    select_button("Lyrics")
    select_button("Quiet room")
    wait_text("0:25 / 2:00")
    select_button(r"Queue \(2\)")
    wait_button("Remove from queue")
    select_button("Playback settings")
    select_button("Player volume −5%")
    wait_text("95%")
    select_button("Mute")
    wait_button("Unmute")
    select_button(r"1\.5×", activate=False, scroll=True)
    press_track("1.5×")
    remote("BACK")
    wait_focus("Playback settings")
    select_button("Play", activate=False)
    cycle_foreground()
    wait_text("0:25 / 2:00")
    wait_button("Seek.*0:25.*")
    wait_focus("Play")
    select_button("Playback settings")
    wait_text("95%")
    wait_button("Unmute")
    select_button(r"1\.5×", activate=False, scroll=True)
    wait_checked_track(r"1\.5×")
    remote("BACK")
    wait_focus("Playback settings")
    select_button("Play", activate=False)
    remote("DPAD_UP")
    wait_focus("Seek.*0:25.*")
    remote("DPAD_RIGHT")
    wait_focus("Seek.*0:30.*")
    remote("BACK")
    wait_focus("Play")
    wait_text("0:25 / 2:00")
    # Leaving the library closes the stream. Edit the persisted cue without
    # opening another playback session or sending a server progress report.
    select_button("Minimize player")
    wait_focus("Coda")
    select_button("Home", activate=False)
    # Each step must move exactly one row even with the compact player present.
    for label in ["Library", "Search", "Live TV", "Downloads", "Files", "Sources"]:
        remote("DPAD_DOWN")
        wait_focus(label)
    remote("DPAD_UP")
    wait_focus("Files")
    remote("DPAD_CENTER")
    select_button("Media library")
    select_button(r"Queue \(2\)")
    wait_text("0:25 / 2:00")
    wait_button("Playback settings", present=False)
    select_button("Play", activate=False)
    for direction, start, target in [("RIGHT", "0:25", "0:30"), ("LEFT", "0:30", "0:25")]:
        remote("DPAD_UP")
        wait_focus(f"Seek.*{start}.*")
        remote("DPAD_" + direction)
        wait_focus(f"Seek.*{target}.*")
        wait_text(f"{start} / 2:00")
        remote("DPAD_CENTER")
        wait_focus("Play")
        wait_text(f"{target} / 2:00")
    remote("BACK")
    select_button("Studio Quartet")
    select_button("Two rooms · Studio Quartet")
    select_button("Stop playback")
    wait_button("Stop playback", present=False)
    wait_button("Play album")
    remote("BACK")
    wait_button("Two rooms · Studio Quartet")
    remote("BACK")
    wait_button("Studio Quartet")
    select_button("Audiobooks")
    select_button("Tidal Reading · 0:27 / 2:00")
    select_button("Pause")
    wait_transport("Play", "Play")
    select_button("Skip intro")
    wait_button("Skip intro", present=False)
    wait_text("0:54 / 2:00")
    wait_focus("Play")
    for steps, target, chapter, commit in [(4, "1:14", "Return", False), (2, "1:04", "Arrival", True)]:
        remote("DPAD_UP")
        wait_focus("Seek.*0:54.*Arrival.*")
        for _ in range(steps):
            remote("DPAD_RIGHT")
        wait_focus(f"Seek.*{target}.*{chapter}.*")
        wait_text("0:54 / 2:00")
        remote("DPAD_CENTER" if commit else "BACK")
        wait_focus("Play")
        wait_text(f"{target if commit else '0:54'} / 2:00")
    select_button("Chapters")
    select_button("1:10 · Return")
    wait_text("1:10 / 2:00")
    select_button("Playback settings")
    wait_text("100%")
    wait_button("Mute")
    select_button(r"1\.0×", activate=False, scroll=True)
    wait_checked_track(r"1\.0×")
    select_button(r"1\.5×", activate=False)
    press_track("1.5×")
    remote("BACK")
    wait_focus("Playback settings")
    select_button("Sleep timer")
    select_button("15 min")
    select_button("Sleep timer · 15 min")
    select_button("Off")
    wait_button("Sleep timer")
    select_button("Stop playback")
    wait_button("Stop playback", present=False)
    remote("BACK")
    wait_focus("Network television")


def test_live_guide():
    open_saved_library()
    select_button("Live TV")
    wait_button(r"Studio broadcast · .+")
    navigation_icon("Back", "live-guide-navigation")
    navigation_icon("Refresh", "live-guide-refresh")
    select_button("Channel tags")
    select_button("Coastal stations")
    select_button("Apply")
    wait_focus("Channel tags")
    wait_button(r"Studio broadcast · .+")
    select_button("Channel tags")
    select_button("Clear all")
    remote("BACK")
    wait_focus("Channel tags")
    select_button("Recommended")
    select_button(r"Studio broadcast · 7 · Studio TV · .+")
    select_button("Watch live")
    wait_focus("Pause")
    wait_pixel("live-channel", (0, 255, 255))
    remote("MEDIA_PAUSE")
    wait_transport("Play", "Play")
    controls = [control_label(node) for node in window()]
    assert not any(label.startswith("Seek") for label in controls), controls
    assert "Play" in controls and not any(re.fullmatch(r"(Back|Forward) \d+ s", label) for label in controls), controls
    for _ in range(2):
        select_button("Statistics")
        wait_text(r"(?s).*Channel input H264 · 256 × 144.*Channel input · Audio track 1 AAC.*")
        select_button("Statistics")
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            labels = [control_label(node) for node in window()]
            if "Play" in labels and not any("Channel input" in label for label in labels):
                break
        else:
            raise AssertionError(f"Channel statistics failed to close: {labels}")
    remote("BACK")
    select_button("Program recording options", scroll=True)
    select_button("Record this program", scroll=True)
    wait_text(r"Recording scheduled\.")
    select_button("Recording timers")
    select_button(r"Studio broadcast · .+")
    select_button("Cancel recording", scroll=True)
    wait_focus("Keep recording")
    remote("DPAD_CENTER")
    wait_button("Confirm cancellation", present=False)
    select_button("Cancel recording", scroll=True)
    wait_focus("Keep recording")
    select_button("Confirm cancellation")
    wait_text(r"No recording timers\.")
    select_button("Series timers")
    select_button(r"Studio reruns · .+")
    select_button("Record on any channel", scroll=True)
    select_button("Record new episodes only", scroll=True)
    select_button("Save timer", scroll=True)
    wait_text(r"Recording timer updated\.")
    wait_text(r"Studio reruns · .+")
    select_button("Recordings")
    select_button("Studio replay · Recorded · Studio TV")
    wait_focus("Pause")
    wait_pixel("recorded-resume", (255, 0, 254))
    remote("MEDIA_PAUSE")
    wait_focus("Play")
    select_button("Audio and subtitles")
    wait_focus("Close")
    track_below("Main · English")
    press_track(track_below("Commentary · French"))
    track_below("Search · Subtitle track")
    press_track(track_below("Off"))
    remote("DPAD_UP")
    wait_focus("Search · Subtitle track")
    adb("shell", "input", "text", "12")
    wait_input("Search · Subtitle track", "12")
    # The TV keyboard covers the matching row and removes it from the
    # accessibility tree. Submit the query before inspecting the results.
    remote("ENTER")
    wait_focus("Director 12", keyboard_closed=True)
    # Filtering the primary menu can reveal the secondary menu's Off
    # option below it. Inspect the complete primary radio group in order.
    snapshot = window()
    primary = next(i for i, node in enumerate(snapshot) if node.get("content-desc") == "Search · Subtitle track")
    secondary = next(i for i, node in enumerate(snapshot) if node.get("content-desc") == "Search · Secondary subtitles")
    results = [control_label(node) for node in snapshot[primary + 1:secondary]
               if node.get("class") == "android.widget.RadioButton"]
    assert results == ["Director 12"], results
    assert snapshot[primary].get("text") == "12"
    assert snapshot[secondary].get("text") != "12"
    wait_button("Clear search")
    remote("BACK")
    wait_focus("Audio and subtitles")
    remote("DPAD_CENTER")
    wait_focus("Close")
    wait_button("Off")
    remote("BACK")
    wait_focus("Audio and subtitles")
    select_button("Quality")
    select_button("360p · 720 kbps")
    wait_pixel("recorded-transcode", (255, 255, 0))
    wait_focus("Play")
    select_button("Quality")
    select_button("Original")
    wait_pixel("recorded-original", (255, 0, 254))
    wait_focus("Play")
    remote("BACK")
    wait_button("Studio replay · Recorded · Studio TV")
    remote("BACK")
    wait_text(r"Studio broadcast · .+")
    remote("BACK")
    wait_focus("Network television")


def test_cached_media():
    # The offline survival case deliberately evicts both gallery directories.
    seeded = adb("shell", "am", "instrument", "-w", "-r", "dev.mediamanager.tv.fixtures/.SeedPhotos")
    assert b"INSTRUMENTATION_CODE: -1" in seeded and b"Seeded 256 photos" in seeded, seeded
    memory = adb("shell", "cat", "/proc/meminfo").decode()
    ram = int(re.search(r"^MemTotal:\s+(\d+)", memory, re.M)[1])
    assert 1024 * 1024 <= ram <= 2 * 1024 * 1024, ram
    launch = reopen_library()
    print(ram, "KiB RAM", flush=True)
    wait_focus("Network television")
    select_button("Files")
    wait_focus(r"Photo 001\.png")
    first_focused, second_resting = check_thumbnail(1)
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_RIGHT")
    wait_focus(r"Photo 002\.png")
    second_focused, first_resting = check_thumbnail(2)
    for focused_width, resting_width in ((first_focused, first_resting), (second_focused, second_resting)):
        assert abs(focused_width - resting_width * 1.035) <= 2, (focused_width, resting_width)
    delivered = adb("shell", "am", "instrument", "-w", "dev.mediamanager.tv.fixtures/.ScrollRemote")
    assert b"Delivered 36 D-pad presses" in delivered, delivered
    index = 2 + 36 * 4
    name = wait_focus(re.escape(f"Photo {index:03d}.png"))
    check_thumbnail(index, centered=True)
    # Cross the recycled initial row twice. A new preferred-focus request
    # on Photo 001 must not pull the remote out of the second column.
    for direction, expected in (("up", 2), ("down", index)) * 2:
        delivered = adb("shell", "am", "instrument", "-w", "-e", "direction", direction,
                        "dev.mediamanager.tv.fixtures/.ScrollRemote")
        assert b"Delivered 36 D-pad presses" in delivered, delivered
        wait_focus(re.escape(f"Photo {expected:03d}.png"))
        check_thumbnail(expected, centered=expected == index)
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
    select_button("Photo information")
    wait_text("Dimensions")
    remote("BACK")
    wait_text(re.escape(f"Photo {index - 6:03d}.png"))
    wait_pixel("lightbox-after-info", color(index - 6))
    remote("BACK")
    wait_focus(re.escape(f"Photo {index - 6:03d}.png"))
    check_thumbnail(index - 6)
    print(json.dumps({"selected": name, "pixel": pixel, "coldStartMs": int(re.search(r"TotalTime: (\d+)", launch)[1])}), flush=True)

    adb("shell", "am", "force-stop", package)
    adb("shell", "am", "start", "-W", "-n", package + "/.MainActivity")
    wait_focus("Network television")
    select_button("Files")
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
    select_button("Manage files")
    wait_focus(r"Photo 001\.png")
    remote("DPAD_CENTER")
    wait_focus("Cancel")
    remote("BACK")
    wait_focus(r"Photo 001\.png")
    check_thumbnail(1)
    remote("DPAD_CENTER")
    wait_focus("Cancel")
    select_button("Delete")
    wait_focus(r"Photo 002\.png")
    assert not any(control_label(node) == "Photo 001.png" for node in window(settled_gallery=True))
    remote("BACK")
    wait_focus(r"Photo 002\.png")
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
    remote("INFO")
    wait_button("Video output · Automatic")
    wait_text(r".*(?:gpu-next|mediacodec_embed).*h264.*", timeout=10)
    remote("INFO")
    wait_button("Video output · Automatic", present=False)
    wait_focus("Play")
    local_comments()
    for commit in [False, True]:
        remote("DPAD_UP")
        wait_focus("Seek.*Opening.*")
        for _ in range(6):
            remote("DPAD_RIGHT")
        wait_focus("Seek.*0:30.*Finale.*")
        wait_seek_thumbnail("seek-preview-commit" if commit else "seek-preview-cancel")
        remote("DPAD_CENTER" if commit else "BACK")
        wait_focus("Play")
        wait_pixel("seek-commit" if commit else "seek-cancel", (255, 0, 254) if commit else green)
    remote("DPAD_UP")
    wait_focus("Seek.*Finale.*")
    for _ in range(6):
        remote("DPAD_LEFT")
    wait_focus("Seek.*0:00.*Opening.*")
    remote("DPAD_CENTER")
    wait_focus("Play")
    wait_pixel("seek-restored", green)
    focus_tracks_from_play()
    remote("DPAD_LEFT")
    wait_focus("Chapters")
    remote("DPAD_UP")
    wait_focus("Seek.*")
    track_below("Play")
    select_button("Chapters", activate=False)
    for chapter, expected_pixel in [("Finale", (255, 0, 254)), ("Opening", (0, 255, 0))]:
        remote("DPAD_CENTER")
        wait_focus("Close")
        track_below("0:00 · Opening")
        if chapter == "Finale":
            track_below("0:30 · Finale")
        remote("DPAD_CENTER")
        wait_transport("Play", "Chapters")
        wait_pixel("chapter-" + chapter.lower(), expected_pixel)
    remote("DPAD_RIGHT")
    wait_focus("Audio and subtitles")
    remote("MEDIA_PLAY")
    wait_transport("Pause", "Audio and subtitles")
    remote("MEDIA_PLAY")
    wait_transport("Pause", "Audio and subtitles")
    # Moving native focus out of either group must not restart the idle timer.
    for cycle, label in enumerate(("Audio and subtitles", "Pause")):
        focused_control = next(node for node in window() if node.get("focused") == "true" and control_label(node) == label)
        x1, y1, x2, y2 = map(int, re.findall(r"-?\d+", focused_control.get("bounds")))
        time.sleep(3.9)
        for check in range(2):
            data = adb("exec-out", "screencap", "-p")
            (out / f"idle-video-{cycle}-{check}.png").write_bytes(data)
            with Image.open(io.BytesIO(data)).convert("RGB") as image:
                pixel = image.getpixel(((x1 + x2) // 2, (y1 + y2) // 2))
                assert max(abs(a - b) for a, b in zip(pixel, (0, 255, 0))) <= 8, pixel
            time.sleep(0.35)
        assert not any(control_label(node) in ("Audio and subtitles", "Pause", "Back to videos") for node in window())
        remote("DPAD_CENTER")
        wait_transport("Pause", "Pause")
    remote("MEDIA_PAUSE")
    wait_transport("Play", "Play")
    focus_tracks_from_play()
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
    cycle_foreground()
    wait_button("Play")
    wait_pixel("restored-subtitle", (0, 0, 255), caption)
    select_button("Audio and subtitles", activate=False)
    focus_forward_from_tracks()
    for _ in range(6):
        remote("DPAD_CENTER")
    magenta = wait_pixel("video-seek", (255, 0, 254))
    remote("DPAD_RIGHT")
    wait_focus("Statistics")
    remote("DPAD_CENTER")
    stats = wait_text(r".*(?:gpu-next|mediacodec_embed).*h264.*", timeout=10)
    remote("DPAD_DOWN")
    wait_focus("Video output · Automatic")
    for mode, output in [("GPU", "gpu-next"), ("Decoder surface", "mediacodec_embed"), ("Automatic", "gpu-next")]:
        remote("DPAD_CENTER")
        wait_focus("Video output · " + mode)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if any(re.search(output + r".*h264.*flac.*(?:aaudio|audiotrack).*(?:s16|s32|float)", node.get("text", ""))
                   for node in window()):
                break
        else:
            raise AssertionError(f"{mode} did not report {output} with H.264 and FLAC speaker output")
        # Audio diagnostics can wrap the statistics onto a second row. Compare
        # the video and the blue subtitle at the same height, clear of the OSD.
        wait_pixel("video-" + output, (255, 0, 254), (0.5, caption[1]))
        if output == "mediacodec_embed":
            select_button("Danmaku")
            select_button("Show danmaku")
            wait_text("2 comments")
            wait_text("Foreground masking is unavailable for this video. Comments are still visible.")
            select_button("Comment filters")
            select_button("Remove filter", scroll=True)
            wait_text("17 comments")
            select_button("Back")
            wait_focus("Comment filters")
            select_button("Close")
            wait_focus("Danmaku")
            visible_comment("comments-decoder-surface", (0, 255, 255))
            wait_button("Foreground mask · .*", present=False)
            select_button("Danmaku")
            select_button("Show danmaku")
            select_button("Close")
            wait_focus("Danmaku")
            select_button("Video output · " + mode, activate=False)
        wait_pixel("subtitle-" + output, (0, 0, 255), caption)
    remote("DPAD_UP")
    wait_focus("Statistics")
    select_button("Audio and subtitles", activate=False)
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
    wait_transport("Pause", "Forward 5 s")
    for _ in range(6):
        remote("DPAD_CENTER")
    wait_transport("Replay", "Forward 5 s")
    remote("MEDIA_PLAY_PAUSE")
    wait_transport("Pause", "Forward 5 s")
    wait_pixel("replayed-video", (0, 255, 0))
    wait_focus("Forward 5 s")
    remote("BACK")
    wait_focus(r"Television colors\.mkv")
    print(json.dumps({"video": "Television colors.mkv", "paused": green, "seek": magenta, "statistics": stats}), flush=True)


def test_books():
    open_saved_library()
    read_books(select_button, wait_focus, wait_text, remote, wait_pixel, wait_secret, adb)
    wait_focus("Network television")


def test_playback_plugin_preferences():
    open_saved_library()
    select_button("Sources")
    # The comments package was explicitly used for the network movie.
    # Scrolling past effects that were never used must not activate them.
    select_button("DandanPlay danmaku · On", activate=False, scroll=True)
    shader = "Standard video shaders · "
    for previous, value in [("On demand", "On"), ("On", "Off"), ("Off", "On demand")]:
        select_button(shader + previous, scroll=True)
        wait_focus(previous)
        select_button(value)
        wait_focus(shader + value)
    open_saved_library()
    select_button("Sources")
    select_button(shader + "On demand", activate=False, scroll=True)


def test_migration_navigation():
    open_saved_library()
    select_button("Sources")
    select_button("Manage server", scroll=True)
    select_button("Create or migrate a server", scroll=True)
    select_button("Import from Jellyfin")
    select_button("Review on this server")
    wait_text("Deployment")
    source = "Source · Jellyfin · "
    select_button(source + "Native installation", scroll=True)
    select_button("Docker container")
    wait_button(source + "Docker container")
    for use_header in (False, True):
        select_button("Continue", scroll=True)
        wait_text("Folders")
        wait_text(r"(?s).*/mnt/television/migration.*")
        navigation_icon("Back to deployment", "migration-folders")
        if use_header:
            select_button("Back to deployment", scroll="up")
        else:
            remote("BACK")
        wait_text("Deployment")
        wait_button(source + "Docker container")
    remote("BACK")
    wait_button("Review on this server")
    remote("BACK")
    wait_focus("Import from Jellyfin")
    select_button("Import from Emby")
    wait_button("Review on this server")
    remote("BACK")
    wait_focus("Import from Emby")
    remote("BACK")
    wait_focus("Create or migrate a server")


def test_backup_review():
    open_saved_library()
    select_button("Sources")
    select_button("Manage server", scroll=True)
    select_button("Copy a backup", scroll=True)
    select_button(r"Backup archive · .*evening\.zip", activate=False, scroll=True)
    remote("DPAD_DOWN")
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        nodes = window()
        review = next((node for node in nodes if node.get("focused") == "true"
                       and node.get("class") == "android.widget.ScrollView" and "/mnt/archive" in control_label(node)), None)
        action = next((node for node in nodes if node.get("content-desc") == "Copy and verify"), None)
        if review is not None and action is not None:
            _, top, _, bottom = map(int, re.findall(r"-?\d+", action.get("bounds")))
            if bottom > top >= int(re.findall(r"-?\d+", review.get("bounds"))[-1]):
                break
    else:
        raise AssertionError("The inline review must expose the following action while it has focus")
    # Read to the end using only the remote. Once the native scroll range
    # is exhausted, a single Down must leave the cards for the action.
    assert review.get("scroll-forward") == "true", "The fixture must exercise a scrolling preview"
    deadline = time.monotonic() + 10
    moved = set()
    while review.get("scroll-forward") == "true":
        position = tuple(node.get("bounds") for node in review.iter("node"))
        if position not in moved:
            moved.add(position)
            remote("DPAD_DOWN")
        if time.monotonic() >= deadline:
            raise AssertionError(f"Could not reach the end of the backup preview: {moved}")
        review = next((node for node in window() if node.get("focused") == "true"
                       and node.get("class") == "android.widget.ScrollView" and "evening.zip" in control_label(node)), None)
        assert review is not None, "Focus left the review before the last line"
    assert review.get("scroll-backward") == "true"
    remote("DPAD_DOWN")
    wait_focus("Copy and verify")
    remote("DPAD_CENTER")
    wait_focus("Cancel")
    wait_text(r"Copy this ZIP to the displayed folder and verify it\? Existing files will be kept\.")
    remote("DPAD_UP")
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        review = next((node for node in window() if node.get("focused") == "true"
                       and node.get("class") == "android.widget.ScrollView"), None)
        if review is not None:
            break
    assert review is not None, "The review must be reachable from Cancel"
    wait_text(r"(?s).*?/mnt/archive.*?A drive failure can destroy both copies\..*")
    wait_text(r"(?s).*?evening\.zip.*?Database.*?Timeline previews.*")
    remote("BACK")
    wait_focus("Copy and verify")
    remote("DPAD_CENTER")
    wait_focus("Cancel")
    remote("DPAD_CENTER")
    wait_focus("Copy and verify")


def test_scheduled_task():
    log = out / "network" / "requests.jsonl"

    def task_reads():
        return sum(request["method"] == "GET" and request["path"] == "ScheduledTasks/" + "7" * 32
                   for request in map(json.loads, log.read_text().splitlines()))

    open_saved_library()
    select_button("Sources")
    select_button("Manage server", scroll=True)
    select_button("Scheduled tasks", scroll=True)
    select_button("Verify artwork", scroll=True)
    for action, prompt, result in [
        ("Run task now", r"Run Verify artwork\?", r"Task start requested\."),
        ("Stop task", r"Stop Verify artwork\?", r"Task cancellation requested\."),
    ]:
        select_button(action, scroll=True)
        wait_focus("Cancel")
        wait_text(prompt)
        reads = task_reads()
        remote("DPAD_CENTER")
        # A cancelled confirmation resumes live updates. Reopen using the
        # original focus only after the selected execution was read again.
        deadline = time.monotonic() + 10
        while task_reads() == reads:
            assert time.monotonic() < deadline, "Missing task refresh after Cancel"
            time.sleep(0.1)
        wait_focus(action)
        remote("DPAD_CENTER")
        wait_focus("Cancel")
        remote("DPAD_DOWN")
        wait_focus(action)
        remote("DPAD_CENTER")
        wait_text(result)
        if action == "Run task now":
            wait_text(r"(?s).*37%.*")
    wait_button("Run task now")
    wait_button("Stop task", present=False)


def test_server_files():
    open_saved_library()
    select_button("Sources")
    select_button("Manage server", scroll=True)
    select_button("Network", scroll=True)
    select_button("Browse files", scroll=True)
    wait_focus("Open directory · Choose")
    remote("DPAD_CENTER")
    wait_focus("Key store")
    remote("DPAD_CENTER")
    select_button("Choose file · Choose")
    wait_focus("Television certificate")
    wait_button("Archives", present=False)
    remote("BACK")
    wait_focus("Choose file · Choose")
    remote("BACK")
    wait_focus("Browse files")
    wait_text(r"No file selected\.")
    wait_button("Apply changes", present=False)
    remote("DPAD_CENTER")
    wait_focus("Open directory · Choose")
    remote("DPAD_CENTER")
    wait_focus("Key store")
    remote("DPAD_CENTER")
    select_button("Choose file · Choose")
    wait_focus("Television certificate")
    remote("DPAD_CENTER")
    wait_focus("Browse files")
    wait_text("Review changes")
    select_button("Apply changes", scroll=True)
    wait_focus("Keep my edits")
    remote("DPAD_CENTER")
    wait_focus("Apply changes")
    wait_text(r"/keys/TV & cinema\.pfx")
    select_button("Apply changes", scroll=True)
    wait_text(r"Changes saved\.")
    select_button("Browse files", activate=False, scroll="up")
    wait_text(r"/keys/TV & cinema\.pfx")
    wait_button("Clear file selection")
    assert not any("server-private" in control_label(node) for node in window())


def test_receiver():
    open_saved_library()
    realtime = sys.argv[2].replace("10.0.2.2", "127.0.0.1") + "/test-realtime"

    def wait_socket():
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            with urllib.request.urlopen(realtime, timeout=5) as response:
                count = json.load(response)["count"]
            if count:
                assert count == 1, count
                return
            time.sleep(0.1)
        raise AssertionError("No catalog socket")

    def update(action):
        request = urllib.request.Request(realtime, json.dumps({"action": action}).encode(), {"Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=5) as response:
            assert response.status == 204

    wait_socket()
    update("change")
    wait_text("New episode available")
    update("lose")
    wait_socket()
    wait_focus("Network television")
    update("inspect")
    select_button("Sources")
    select_button("Receive on this TV", scroll=True)
    instructions = r"On the same account, choose Play on another device\."
    wait_text(instructions)
    address = sys.argv[2].replace("10.0.2.2", "127.0.0.1") + "/test-receiver"
    log = out / "network" / "requests.jsonl"

    def events():
        return [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]

    def wait_event(offset, check, timeout=18):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            for event in events()[offset:]:
                if check(event):
                    return event
            time.sleep(0.1)
        raise AssertionError(events()[offset:][-12:])

    def send(action):
        offset = len(events())
        request = urllib.request.Request(address, json.dumps({"action": action}).encode(), {"Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=5) as response:
            assert response.status == 204
        return offset

    def change(action, **expected):
        return wait_event(send(action), lambda event: event.get("item") == "Receiver movie"
                          and event["path"] == "Sessions/Playing/Progress"
                          and all(event.get(key) == value for key, value in expected.items()))

    def wait_overlay(visible, statistics=False):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            snapshot = hierarchy()
            if snapshot.get("package") != package:
                continue
            labels = [node.get("content-desc") or node.get("text") or "" for node in snapshot.iter("node")]
            if visible and "Play" not in labels:
                continue
            if not visible and {"Play", "Pause", "Statistics", "Audio and subtitles"}.intersection(labels):
                continue
            if any(re.search(r"(?:gpu-next|mediacodec_embed).*h264", label) for label in labels) == statistics:
                return
        raise AssertionError(f"Expected visible={visible} statistics={statistics}, found {ET.tostring(snapshot)}")

    display = {"ToggleStats", "ToggleOsd"}

    def wait_display(offset, active):
        wait_event(offset, lambda event: "SetAudioStreamIndex" in event.get("commands", [])
                   and display.intersection(event["commands"]) == (display if active else set()))

    preview = send("preview")
    wait_text(".*Receiver movie.*")
    assert not any(event["path"].endswith("PlaybackInfo") or event["path"] == "Sessions/Playing" for event in events()[preview:])
    remote("BACK")
    wait_text(instructions)
    send("notice")
    wait_text(".*Screening room ready.*")
    select_button("Close")
    wait_text(instructions)
    opened = send("play")
    wait_event(opened, lambda event: event["path"] == "Sessions/Playing" and event.get("item") == "Receiver movie", 40)
    wait_pixel("receiver-resume", (255, 0, 254))
    wait_event(opened, lambda event: (display | {"SetAudioStreamIndex", "SetSubtitleStreamIndex", "Mute", "SetVolume"})
               .issubset(event.get("commands", [])))
    change("pause", paused=True)
    send("stats")
    wait_overlay(True, statistics=True)
    send("stats")
    wait_overlay(True)
    send("osd")
    wait_overlay(False)
    wait_pixel("receiver-hidden", (255, 0, 254))
    send("stats")
    wait_overlay(True, statistics=True)
    send("osd")
    wait_overlay(False)
    send("osd")
    wait_overlay(True)
    wait_focus("Play")
    before_dialog = send("notice")
    wait_text(".*Screening room ready.*")
    wait_display(before_dialog, False)
    before_close = len(events())
    select_button("Close")
    wait_display(before_close, True)
    send("toast")
    wait_text(".*Check the speakers.*")
    before_menu = len(events())
    select_button("Audio and subtitles")
    wait_focus("Close")
    wait_checked_track("Main · English")
    wait_display(before_menu, False)
    send("stats")
    send("osd")
    change("audio", audio=2, paused=True)
    wait_checked_track("Commentary · French")
    before_close = len(events())
    remote("BACK")
    wait_focus("Audio and subtitles")
    wait_display(before_close, True)
    wait_overlay(True)
    change("subtitle", audio=2, subtitle=4)
    change("external", audio=2, subtitle=5)
    change("off", audio=2, subtitle=-1)
    change("volume", volume=36)
    change("mute", muted=True)
    change("unmute", muted=False)
    offset = send("seek")
    wait_pixel("receiver-seek", (0, 255, 0))
    wait_event(offset, lambda event: event["path"] == "Sessions/Playing/Progress"
               and event.get("paused") and abs(event["position"] - 120000000) < 10000000)
    for action, count in (("insert", 3), ("append", 4)):
        report = wait_event(send(action), lambda event: event["path"] == "Sessions/Playing/Progress"
                            and event.get("paused") and len(event.get("queue", [])) == count)
        assert report["queue"][1]["PlaylistItemId"] == report["occurrence"]
    change("repeat", repeat="RepeatAll", paused=True)
    mixed = change("shuffle", repeat="RepeatAll", order="Shuffle", paused=True)
    assert mixed["queue"][0]["PlaylistItemId"] == report["occurrence"]
    assert change("restore", repeat="RepeatAll", order="Default", paused=True)["queue"] == report["queue"]
    for action, index in (("next", 2), ("previous", 1)):
        started = wait_event(send(action), lambda event: event["path"] == "Sessions/Playing"
                             and event.get("item") == "Receiver movie", 40)
        assert started["queue"] == report["queue"]
        assert started["repeat"] == "RepeatAll" and started["order"] == "Default"
        assert started["occurrence"] == report["queue"][index]["PlaylistItemId"]
        assert started["position"] < 100000000
    closed = send("stop")
    wait_text(instructions)
    wait_event(closed, lambda event: event.get("enabled") and event.get("commands") ==
               ["DisplayMessage", "DisplayContent", "SetRepeatMode", "SetShuffleQueue", "SetCurrentPlaylistItem", "MovePlaylistItem", "RemoveFromPlaylist"])
    wait_event(closed, lambda event: event.get("playable") == ["Video", "Audio"])
    audio = send("listen")
    song = wait_event(audio, lambda event: event["path"] == "Sessions/Playing" and event.get("item") == "Coda", 40)
    assert 135000000 <= song["position"] < 230000000
    assert song["volume"] == 36 and song["muted"] is False
    order = song["queue"]
    assert len(order) == 3 and order[0]["Id"] == order[1]["Id"] and order[2]["Id"] != order[1]["Id"]
    assert song["occurrence"] == order[1]["PlaylistItemId"] != order[0]["PlaylistItemId"]
    wait_text("Play queue · 2 / 3")
    wait_event(send("pause"), lambda event: event.get("item") == "Coda" and event.get("paused") is True)
    send("stats")
    send("osd")
    wait_text("Play queue · 2 / 3")
    wait_event(send("seek"), lambda event: event.get("item") == "Coda" and event.get("paused")
               and abs(event["position"] - 120000000) < 10000000)
    for action, target in (("forward", 42), ("rewind", 12)):
        wait_event(send(action), lambda event: event["path"] == "Sessions/Playing/Progress"
                   and event.get("occurrence") == song["occurrence"] and event.get("paused")
                   and abs(event["position"] / 10000000 - target) < 1)
    wait_event(send("listeningVolume"), lambda event: event.get("volume") == 52 and event.get("item") == "Coda")
    wait_event(send("mute"), lambda event: event.get("muted") is True and event.get("item") == "Coda")
    select_button("Playback settings")
    wait_text("52%")
    for button, muted in [("Unmute", False), ("Mute", True)]:
        offset = len(events())
        select_button(button)
        wait_event(offset, lambda event: event.get("item") == "Coda" and event.get("occurrence") == song["occurrence"]
                   and event.get("volume") == 52 and event.get("muted") is muted and event.get("paused") is True)
    remote("BACK")
    wait_focus("Playback settings")
    announcements = [event for event in events()[audio:] if event["path"].endswith("Sessions/Capabilities/Full")]
    assert len(announcements) == 1 and {"Mute", "SetVolume"}.issubset(announcements[0]["commands"]), announcements
    # Two queue entries refer to the same song. A hardware key must change
    # occurrence exactly once and keep the receiver's current sound settings.
    for key, index in (("MEDIA_PREVIOUS", 0), ("MEDIA_NEXT", 1)):
        offset = len(events())
        remote(key)
        wait_event(offset, lambda event: event["path"] == "Sessions/Playing/Stopped"
                   and event.get("occurrence") == song["occurrence"])
        song = wait_event(offset, lambda event: event["path"] == "Sessions/Playing" and event.get("item") == "Coda", 40)
        assert song["queue"] == order and song["occurrence"] == order[index]["PlaylistItemId"]
        assert song["volume"] == 52 and song["muted"] is True
        wait_text(f"Play queue · {index + 1} / 3")
        wait_focus("Pause")
    next_item = send("next")
    wait_event(next_item, lambda event: event["path"] == "Sessions/Playing/Stopped" and event.get("occurrence") == song["occurrence"])
    reading = wait_event(next_item, lambda event: event["path"] == "Sessions/Playing" and event.get("item") == "Tidal Reading", 40)
    assert reading["queue"] == order and reading["occurrence"] == order[2]["PlaylistItemId"]
    assert reading["volume"] == 52 and reading["muted"] is True
    wait_event(send("unmute"), lambda event: event.get("muted") is False and event.get("item") == "Tidal Reading")
    wait_text("Play queue · 3 / 3")
    wait_event(send("stop"), lambda event: event["path"] == "Sessions/Playing/Stopped" and event.get("item") == "Tidal Reading")
    wait_text(instructions)
    select_button("Stop receiving")
    wait_event(closed, lambda event: event.get("enabled") is False)


def test_directory_source():
    open_saved_library()
    select_button("Sources")
    select_button("AList", scroll=True)
    select_button("Sign in to AList", scroll=True)
    wait_focus("Back")
    remote("DPAD_DOWN")
    for label, credential in [("Server URL", sys.argv[2] + "/directory"), ("Username", "viewer"), ("Password", "tv-files")]:
        enter_credential(label, credential)
        remote("ENTER")
    for label in ["One-time code", "Starting folder", "Folder password"]:
        wait_focus(label)
        remote("ENTER")
    wait_button("Server files")
    select_button("Server files")
    wait_focus("Café")
    remote("DPAD_CENTER")
    wait_focus(r"Sea #2\.mkv")
    remote("DPAD_CENTER")
    wait_focus("Play")
    remote("DPAD_CENTER")
    wait_focus("Pause")
    wait_pixel("directory-play", (0, 255, 0))
    remote("MEDIA_PAUSE")
    wait_focus("Play")
    select_button("Audio and subtitles")
    wait_focus("Close")
    companions = [r".*Sea #2\.fr\.flac.*", r".*Sea #2\.es\.srt.*"]
    for track in companions:
        select_button(track, activate=False, scroll=True)
        remote("DPAD_CENTER")
        wait_checked_track(track)
    remote("BACK")
    wait_focus("Audio and subtitles")
    cycle_foreground()
    wait_button("Play")
    wait_pixel("directory-restore", (0, 255, 0))
    select_button("Audio and subtitles")
    wait_focus("Close")
    for track in companions:
        select_button(track, activate=False, scroll=True)
        wait_checked_track(track)
    # A subsequent embedded selection must replace the saved companion,
    # while the external subtitle is still rebound on the next surface.
    select_button("Commentary · French", activate=False, scroll=True)
    press_track("Commentary · French")
    remote("BACK")
    wait_focus("Audio and subtitles")
    cycle_foreground()
    wait_button("Play")
    wait_pixel("directory-embedded-restore", (0, 255, 0))
    select_button("Audio and subtitles")
    wait_focus("Close")
    for track in ["Commentary · French", companions[1]]:
        select_button(track, activate=False, scroll=True)
        wait_checked_track(track)
    remote("BACK")
    wait_focus("Audio and subtitles")
    remote("BACK")
    wait_focus(r"Play|Resume playback · .*")
    remote("BACK")
    wait_focus(r"Sea #2\.mkv")
    remote("BACK")
    wait_focus("Café")
    remote("BACK")
    wait_button("Server files")
    reopen_library()
    select_button("Server files")
    wait_focus("Café")
    remote("DPAD_CENTER")
    wait_focus(r"Sea #2\.mkv")
    select_button(r"Timed\.mkv")
    wait_focus("Play")
    remote("DPAD_CENTER")
    wait_focus("Pause")
    wait_pixel("signed-directory-play", (0, 255, 0))
    remote("MEDIA_PAUSE")
    wait_focus("Play")
    select_button("Forward 5 s", activate=False)
    for _ in range(6):
        remote("DPAD_CENTER")
    wait_pixel("signed-directory-seek", (255, 0, 254))

    log = out / "network" / "requests.jsonl"

    def wait_signed_input(phase, after=0):
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            lines = log.read_text(encoding="utf-8").split("\n")[after:-1]
            media = [json.loads(line) for line in lines if '"signedMovie":true' in line and '"method":"GET"' in line]
            if media:
                status = media[-1]
                assert not status.get("status"), status
                if status["phase"] == phase:
                    if after:
                        rows = [json.loads(line) for line in lines]
                        opened = next((i for i, row in enumerate(rows)
                                       if row.get("signedMovie") and row.get("from") == 0), None)
                        if opened is None:
                            time.sleep(0.2)
                            continue
                        assert any(row["path"] == "directory/api/fs/list" and row.get("code") == 200
                                   for row in rows[:opened]), "The surface reopened before the source checked the file"
                    return time.monotonic() + status["until"] / 1000 - time.time()
            time.sleep(0.2)
        raise AssertionError(f"Expected signed input {phase}, got {media[-3:]}")

    # The new ticket must be used by mpv, not just returned to the plugin.
    cutoff = wait_signed_input(2)
    wait_button("Play")
    wait_pixel("signed-directory-renew", (255, 0, 254))
    cycle_foreground(resume_after=cutoff)
    wait_signed_input(3)
    wait_button("Play")
    wait_pixel("signed-directory-resume", (255, 0, 254))
    # Even before the next cutoff, ask the source before opening a new
    # decoder. The source may return the same still valid ticket.
    before = len(log.read_text(encoding="utf-8").split("\n")) - 1
    cycle_foreground()
    wait_signed_input(3, after=before)
    wait_button("Play")
    wait_pixel("signed-directory-rechecked", (255, 0, 254))
    remote("BACK")
    wait_focus(r"Resume playback · 0:[23]\d")
    remote("BACK")
    wait_focus(r"Timed\.mkv")


def test_home_sections():
    reopen_library()
    select_button("Sources")
    select_button("Sign in to Emby Server", scroll=True)
    wait_focus("Back")
    remote("DPAD_DOWN")
    for label, credential in [("Server URL", sys.argv[2] + "/home"), ("Username", "reader"), ("Password", "tv-sections")]:
        enter_credential(label, credential)
        remote("ENTER")
    # Adding a server preserves the preferred account's merged layout.
    # Open only the new account before editing its private sections.
    wait_button("Network television", timeout=30)
    wait_button("Cliff walk", present=False)
    select_button("Sources")
    select_button(r"Active source · .* · reader", scroll=True)
    wait_button("Cliff walk", timeout=30)
    wait_button("Network television", present=False)
    select_button("Customize home")
    select_button("Edit section · Hiking")
    select_button("Tags · Quiet", scroll=True)
    select_button("Search · Tags", activate=False)
    adb("shell", "input", "text", "alp")
    wait_input("Search · Tags", "alp")
    remote("ENTER")
    wait_focus("Alpine", keyboard_closed=True)
    remote("DPAD_CENTER")
    select_button("Quiet")
    wait_button("Quiet", present=False)
    select_button("Done")
    wait_focus("Tags · Alpine")
    select_button("Save", scroll=True)
    wait_text("Saved")
    select_button("Edit section · Watch later")
    select_button("Playlist · Evening", scroll=True)
    select_button("Load more")
    wait_focus("Weekend")
    remote("DPAD_CENTER")
    wait_focus("Playlist · Weekend")
    select_button("Save", scroll=True)
    wait_button("Edit section · Watch later", timeout=20)
    reopen_library()
    wait_button("Alpine ridge", timeout=30)
    select_button("Customize home")
    select_button("Edit section · Hiking")
    select_button("Tags · Alpine", scroll=True)
    wait_button("Quiet")
    remote("BACK")
    wait_focus("Tags · Alpine", keyboard_closed=True)
    select_button("Cancel", scroll=True)
    select_button("Edit section · Watch later")
    # The current choice is now on the second page. Loading it must land on
    # that radio even after a cold launch, without selecting or saving again.
    select_button("Playlist · Weekend", scroll=True)
    wait_button("Evening")
    select_button("Load more")
    wait_focus("Weekend")
    remote("BACK")
    wait_focus("Playlist · Weekend", keyboard_closed=True)


def run_scenario(check):
    @wraps(check)
    def run():
        try:
            # Storage and gallery checks need their own instrumentation.
            if check in (test_network_library, test_cached_media):
                check()
            else:
                with observe_windows():
                    check()
        except Exception:
            # Keep the first failure visible even if a later case times out.
            traceback.print_exc()
            raise
    return run


def save_window(case):
    (out / f"{case}-screen.png").write_bytes(adb("exec-out", "screencap", "-p"))
    snapshot = out / "window.xml"
    if snapshot.is_file():
        snapshot.replace(out / f"{case}-window.xml")


try:
    # Authenticate once through the remote. Each remaining case cold-launches the release app.
    suite = unittest.TestSuite()
    for check in (test_network_library, test_cached_media, test_music, test_live_guide, test_books, test_receiver,
                  test_playback_plugin_preferences, test_server_files, test_migration_navigation, test_backup_review, test_scheduled_task,
                  test_directory_source, test_home_sections):
        suite.addTest(unittest.FunctionTestCase(run_scenario(check), tearDown=partial(save_window, check.__name__)))
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        sys.exit(1)
finally:
    events = adb("logcat", "-d", "-b", "events", "-s", "am_proc_died:I", "am_crash:I", "am_anr:I", "am_kill:I")
    (out / "process-events.log").write_bytes(b"\n".join(line for line in events.splitlines() if package.encode() in line))
    (out / "device.log").write_bytes(adb("logcat", "-d", "-s", "ReactNativeJS:V", "ReactNative:W", "AndroidRuntime:E", "MMPlayback:I"))
    adb("shell", "am", "force-stop", package)
