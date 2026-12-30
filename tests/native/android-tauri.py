import io
import os
import re
import shlex
import subprocess
import sys
import time
import traceback
import xml.etree.ElementTree as ET
from contextlib import contextmanager
from pathlib import Path

from PIL import Image
from android_host_core import watch_emulator
from android_install import install_apk

apk, fixture, output = map(Path, sys.argv[1:])
output.mkdir(parents=True, exist_ok=True)
package = "dev.mediamanager.client"
filename = "MediaManager Colors.mkv"
hierarchy = "/data/local/tmp/mediamanager-tauri.xml"


def emulator_status(stage):
    """Correlate the host's Linux worker thread ids without publishing them."""
    print("Phone checkpoint:", stage, flush=True)
    if "RUNNER_TEMP" not in os.environ:
        return
    pid_file = Path(os.environ["RUNNER_TEMP"]) / "phone-emulator.pid"
    try:
        pid = pid_file.read_text().strip()
        if not pid.isdecimal():
            return
        process = Path("/proc") / pid
        if not process.exists():
            return "exited"
        status = (process / "status").read_text()
        if re.search(r"^(?:State:\s+[ZX]|CoreDumping:\s+1$)", status, re.M):
            return "exited"
        threads = [item.name for item in (process / "task").iterdir() if item.name.isdecimal()]
        with pid_file.with_suffix(".tids").open("a") as out:
            out.write(" ".join(threads) + "\n")
        return "running"
    except OSError:
        return


def adb(*args):
    return subprocess.check_output(["adb", *map(str, args)], timeout=40)


def screen():
    for _ in range(3):
        try:
            adb("shell", "rm", "-f", hierarchy)
            receipt = adb("shell", "uiautomator", "dump", hierarchy)
            if hierarchy.encode() in receipt or subprocess.run(
                ["adb", "shell", "test", "-s", hierarchy], check=False
            ).returncode == 0:
                data = adb("exec-out", "cat", hierarchy)
                (output / "window.xml").write_bytes(data)
                return list(ET.fromstring(data).iter("node"))
        except subprocess.CalledProcessError as error:
            # UIAutomation can lose its own Binder descriptor during a display rotation.
            if error.returncode not in (137, 139):
                raise
        time.sleep(0.5)
    return []


def label(node):
    return node.get("text") or node.get("content-desc") or ""


def rectangle(node):
    return tuple(map(int, re.findall(r"-?\d+", node.get("bounds"))))


def track_panel_height(action):
    # Read the same hierarchy that supplied the button. The first audio
    # track itself is reachable in both the compact and expanded layouts.
    tree = ET.parse(output / "window.xml")
    drawers = [node for node in tree.iter("node") if label(node) == "Audio and subtitles"
               and any(label(child) == action for child in node.iter("node"))]
    assert len(drawers) == 1, (action, len(drawers))
    left, top, right, bottom = rectangle(drawers[0])
    assert left < right and top < bottom, action
    return bottom - top


def tap(node, fraction=0.5, vertical=0.5):
    left, top, right, bottom = rectangle(node)
    adb("shell", "input", "tap", round(left + (right - left) * fraction), round(top + (bottom - top) * vertical))


def find(name, seconds=25, reveal_controls=False, foreground_player=False):
    deadline = time.monotonic() + seconds
    while True:
        nodes = screen()
        # WebView can expose the range's spoken value and accessible name together.
        # A WebView can publish accessibility labels before the first layout
        # assigns tap targets. Keep the actual inset check on the laid-out node.
        candidates = (n for n in nodes if name in (n.get("text"), n.get("content-desc"))
                      or (n.get("class") == "android.widget.SeekBar" and label(n).endswith(", " + name)))
        target = next((n for n in candidates for left, top, right, bottom in [rectangle(n)]
                       if right > left and bottom > top), None)
        if target is not None and not reveal_controls:
            return target
        if foreground_player and any(n.get("resource-id") == "android:id/alertTitle"
                                     and label(n) == "Pixel Launcher isn't responding" for n in nodes):
            close = next((n for n in nodes if n.get("resource-id") == "android:id/aerr_close"), None)
            if close is not None:
                (output / "launcher-dialog.xml").write_bytes((output / "window.xml").read_bytes())
                print("Closing the system launcher's ANR dialog before choosing a document", flush=True)
                tap(close)
                adb("shell", "am", "start", "-W", "-n", package + "/.MainActivity")
                foreground_player = False
                continue
        if reveal_controls:
            # The restored native video can present before its new WebView is ready to receive input.
            if any(n.get("package") == "android" and n.get("resource-id") == "android:id/aerr_close" for n in nodes):
                raise AssertionError("Android reported an unresponsive player after restoration")
            player = next((n for n in nodes if n.get("package") == package and n.get("class") == "android.webkit.WebView"), None)
            if player is not None and target is not None and target.get("package") == package:
                return target
            if player is not None and any(n.get("package") == package and label(n) in ("Open file", filename) for n in nodes):
                # Tap the empty stage above the centered transport button so an already-visible Pause video button is not double-toggled.
                tap(player, vertical=0.35)
        if time.monotonic() >= deadline:
            raise AssertionError(f"Cannot find {name}: {[label(n) for n in nodes if label(n)]}")
        time.sleep(0.25)


def pause_playback(seconds=25):
    deadline = time.monotonic() + seconds
    while True:
        nodes = screen()
        if any(label(n) == "Play" for n in nodes):
            return
        if any(n.get("package") == "android" and n.get("resource-id") == "android:id/aerr_close" for n in nodes):
            raise AssertionError("Android reported an unresponsive player after restoration")
        target = next((n for n in nodes if label(n) == "Pause"
                       for left, top, right, bottom in [rectangle(n)] if right > left and bottom > top), None)
        player = next((n for n in nodes if n.get("package") == package and n.get("class") == "android.webkit.WebView"), None)
        if target is not None:
            # UIAutomation lists the controls even when the overlay is hidden
            # and ignores taps. Check the actual white glyph in this solid
            # color fixture before sending a touch to its accessibility bounds.
            with Image.open(io.BytesIO(adb("exec-out", "screencap", "-p"))) as image:
                region = image.convert("RGB").crop(rectangle(target))
                visible = sum(min(pixel) > 180 for pixel in region.getdata()) > 60
            if not visible and player is not None:
                tap(player, vertical=0.35)
                time.sleep(0.45)
            tap(target)
        elif player is not None and any(n.get("package") == package and label(n) in ("Open file", filename) for n in nodes):
            tap(player, vertical=0.35)
        if time.monotonic() >= deadline:
            raise AssertionError(f"Cannot pause playback: {[label(n) for n in nodes if label(n)]}")
        time.sleep(0.35)


def current_renderer():
    history = adb("logcat", "-d", "-s", "ActivityManager:I", "-v", "raw").decode(errors="replace")
    owned = re.findall(r"(?m)^Start proc (\d+):([^/\s]+:sandboxed_process[^/\s]*)/[^\n]*? for\s+\{" +
                       re.escape(package) + r"/org\.chromium\.content\.app\.SandboxedProcessService", history)
    if not owned:
        return None
    pid, name = owned[-1]
    process = subprocess.run(["adb", "shell", "su", "0", "cat", f"/proc/{pid}/cmdline"], capture_output=True)
    if process.returncode == 0 and process.stdout.split(b"\0", 1)[0].decode() == name:
        return pid
    return None


reader_package = "dev.mediamanager.surfacetest"


def wait_for_touch_exploration(enabled):
    marker = b"touchExplorationEnabled=" + (b"true" if enabled else b"false")
    deadline = time.monotonic() + 15
    while marker not in adb("shell", "dumpsys", "accessibility"):
        if time.monotonic() >= deadline:
            raise AssertionError(f"Android did not report {marker.decode()}")
        time.sleep(0.25)


@contextmanager
def playback_screen_reader():
    settings = {key: adb("shell", "settings", "get", "secure", key).decode().strip()
                for key in ("enabled_accessibility_services", "accessibility_enabled")}
    services = settings["enabled_accessibility_services"]
    enabled = [] if services in ("null", "") else services.split(":")
    component = reader_package + "/.RestoredControls"
    try:
        if component not in enabled:
            adb("shell", "settings", "put", "secure", "enabled_accessibility_services", ":".join([*enabled, component]))
        adb("shell", "settings", "put", "secure", "accessibility_enabled", "1")
        wait_for_touch_exploration(True)
        yield
    except Exception:
        (output / "accessibility-services.txt").write_bytes(adb("shell", "dumpsys", "accessibility"))
        raise
    finally:
        for key, value in settings.items():
            if value == "null":
                adb("shell", "settings", "delete", "secure", key)
            else:
                adb("shell", "settings", "put", "secure", key, shlex.quote(value))


def check_controls(activate, may_reopen=False, reference=None):
    request = str(time.monotonic_ns())
    extra = ["--es", "reference", shlex.quote(reference)] if reference else []
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        accepted = adb("shell", "am", "broadcast", "-p", reader_package, "-a", reader_package + ".CHECK_CONTROLS",
                       "--es", "request", request, "--es", "document", shlex.quote(filename),
                       "--ez", "activate", str(activate).lower(), "--ez", "mayReopen", str(may_reopen).lower(), *extra)
        if b"result=-1" in accepted:
            break
        time.sleep(0.25)
    else:
        raise AssertionError("The playback accessibility service did not connect")
    deadline = time.monotonic() + 45
    while time.monotonic() < deadline:
        lines = adb("logcat", "-d", "-s", "MMControls:I", "-v", "raw").decode(errors="replace").splitlines()
        for line in lines:
            if line.startswith(request + " "):
                return line[len(request) + 1:]
        time.sleep(0.25)
    raise AssertionError("The playback accessibility service did not report its result")


def start_running_player():
    adb("shell", "am", "start", "-W", "-n", package + "/.MainActivity")
    pid = adb("shell", "pidof", "-s", package).decode().strip()
    deadline = time.monotonic() + 20
    while b"pluginId: playback, command: status" not in adb("logcat", "-d", "--pid=" + pid, "-s", "Tauri/Plugin:V", "-v", "raw"):
        if time.monotonic() >= deadline:
            raise AssertionError("The new player's WebView did not begin polling playback status")
        time.sleep(0.25)
    return pid


def reclaim_background_player(pid):
    # DocumentsUI can already have accessibility focus while the caller is still stopping.
    # Reclaim only after Android has saved the activity that owns the pending result.
    deadline = time.monotonic() + 30
    activity = b""
    while time.monotonic() < deadline:
        active = subprocess.run(["adb", "shell", "pidof", "-s", package], capture_output=True)
        if active.stdout.decode().strip() != pid:
            return
        activity = adb("shell", "dumpsys", "activity", "-a", "-p", package, "activities")
        if re.search(rb"\bmHaveState=true\b[^\n]*\n\s*state=STOPPED\b", activity):
            adb("shell", "am", "kill", "--user", "current", package)
        time.sleep(0.25)
    (output / "reclaim-activity.txt").write_bytes(activity)
    raise AssertionError(f"Android did not reclaim stopped player process {pid}")


def compare_reader_buttons():
    player = package + "/.MainActivity"
    adb("shell", "am", "start", "-W", "--activity-reorder-to-front", "-n", player)
    with (output / "reader-references.txt").open("w", encoding="utf-8") as record:
        def check_button(name, case):
            result = check_controls(activate=True, reference=name)
            print(f"{case}: {result}", file=record, flush=True)
            print(f"Screen reader reference {case}: {result}", flush=True)
            return result

        def check_picker(case):
            if check_button("Open file", case) == "OK":
                adb("shell", "input", "keyevent", "KEYCODE_BACK")

        with playback_screen_reader():
            check_picker("Running player Open file")
            adb("shell", "am", "start", "-W", "-n", reader_package + "/.ReaderReferenceActivity")
            try:
                for name in ("Native button", "WebView button"):
                    check_button(name, name)
            finally:
                adb("shell", "input", "keyevent", "KEYCODE_BACK")


def trace_failed_stop(stage, player):
    # Attach the debugger only after a real reader action has failed.
    port = adb("forward", "tcp:0", "localabstract:webview_devtools_remote_" + player).decode().strip()

    def trace(mode):
        receipt = subprocess.run(["node", str(Path(__file__).with_name("android-ax-events.mjs")), port, mode],
                                 capture_output=True, timeout=15)
        (output / f"{stage}-dom-{mode}.txt").write_bytes(receipt.stdout + receipt.stderr)

    try:
        trace("arm")
        check_controls(activate=True)
        trace("read")
    finally:
        adb("forward", "--remove", "tcp:" + port)


def stop_by_touch(stage):
    tap(find("Stop playback", reveal_controls=True))
    color((0, 0, 0))
    find("Open file")
    assert not any(label(n) == filename for n in screen()), f"{stage} still shows the document"


def replace_renderer(touch=False):
    original = current_renderer()
    player = adb("shell", "pidof", "-s", package).decode().strip()
    assert original and player, "The active player must own a live renderer"
    previous_loss = b"Replacing the closed WebView renderer" in adb("logcat", "-d", "--pid=" + player, "-s", "MMPlayback:W", "-v", "raw")
    adb("shell", "su", "0", "kill", "-TERM", original)
    deadline = time.monotonic() + 40
    while time.monotonic() < deadline:
        replacement = current_renderer()
        if replacement and replacement != original:
            break
        if touch and previous_loss:
            reopen = next((node for node in screen() if label(node) == "Reopen player" and node.get("clickable") == "true"), None)
            if reopen is not None:
                tap(reopen)
                previous_loss = False
        time.sleep(0.25)
    else:
        raise AssertionError("The player did not acquire a new WebView renderer")
    assert adb("shell", "pidof", "-s", package).decode().strip() == player, "The native player process restarted"
    print(f"Replaced WebView renderer {original} with {replacement} inside player {player}", flush=True)


def verify_reader_playback(stage, record):
    # UIAutomator suppresses other accessibility services when it inspects a window. Start a
    # separate player for each reader scenario and leave its virtual node tree to that service.
    adb("shell", "am", "force-stop", package)
    if stage == "restored":
        wait_for_touch_exploration(False)
        player = start_running_player()
    with playback_screen_reader():
        if stage == "fresh":
            player = start_running_player()
        for action in ("Open file", filename, "Pause"):
            result = check_controls(activate=True, reference=action)
            print(f"{stage} {action}: {result}", file=record, flush=True)
            assert result == "OK", f"{stage} screen reader {action}: {result}"
            if stage == "fresh" and action == "Open file":
                reclaim_background_player(player)
            if stage == "fresh" and action == filename:
                replacement = adb("shell", "pidof", "-s", package).decode().strip()
                assert replacement.isdecimal() and replacement != player, "The document did not reopen in a new player process"
                player = replacement
        color((0, 255, 0))
        if stage == "restored":
            result = check_controls(activate=False, may_reopen=True)
            assert result == "OK", f"Could not focus Stop before renderer replacement: {result}"
            replace_renderer()
            color((0, 255, 0))
        result = check_controls(activate=True)
        print(f"{stage} Stop playback: {result}", file=record, flush=True)
        if result != "OK":
            (output / f"{stage}-before-stop.png").write_bytes(adb("exec-out", "screencap", "-p"))
            trace_failed_stop(stage, player)
            raise AssertionError(f"{stage} screen reader Stop: {result}")
        color((0, 0, 0))


def choose(reclaim_process=False):
    def document(nodes):
        labels = (filename, "Preview the file " + filename)
        return next((node for node in nodes if node.get("package", "").endswith("documentsui")
                     and node.get("resource-id", "").endswith(":id/item_root")
                     and node.get("clickable") == "true"
                     and any(label(child) in labels for child in node.iter("node"))), None)

    button = find("Open file", foreground_player=True)
    original_pid = adb("shell", "pidof", "-s", package).decode().strip()
    assert original_pid.isdecimal()
    bounds = rectangle(button)
    # A portrait edge-to-edge window must leave the status bar above the entire control.
    status = adb("shell", "dumpsys", "window", "displays").decode(errors="replace")
    bar = re.search(r"type=statusBars\s+frame=\[0,0\]\[\d+,(\d+)\]\s+visible=true", status)
    if bar:
        assert bounds[1] >= int(bar.group(1)), f"Open file {bounds} overlaps the status bar {bar.group(1)}"
    tap(button)
    deadline = time.monotonic() + 25
    next_tap = time.monotonic() + 4
    while True:
        visible = screen()
        nodes = [node for node in visible if node.get("package", "").endswith("documentsui")]
        if nodes:
            break
        if time.monotonic() >= deadline:
            raise AssertionError("The Android document picker did not become the foreground activity")
        button = next((node for node in visible if node.get("package") == package and label(node) == "Open file"), None)
        if button is not None and time.monotonic() >= next_tap:
            tap(button)
            next_tap = time.monotonic() + 4
    if reclaim_process:
        reclaim_background_player(original_pid)
        nodes = screen()
        assert any(n.get("package", "").endswith("documentsui") for n in nodes)
    item = document(nodes)
    if item is None:
        drawer = next((n for n in nodes if label(n) in ("Show roots", "Show navigation drawer", "Open navigation drawer")), None)
        if drawer is not None:
            tap(drawer)
            tap(find("Downloads"))
        deadline = time.monotonic() + 25
        while item is None:
            nodes = screen()
            item = document(nodes)
            if item is None and time.monotonic() >= deadline:
                raise AssertionError(f"Missing selectable document {filename}: {[label(n) for n in nodes if label(n)]}")
    # DocumentsUI draws its sticky section header above the grid. A clipped card's center can hit that header.
    header = next((node for node in nodes if node.get("resource-id", "").endswith(":id/header_title")), None)
    top_edge = rectangle(header)[3] if header is not None else 0
    display = adb("shell", "dumpsys", "window", "displays").decode(errors="replace")
    nav = re.search(r"type=navigationBars\s+frame=\[0,(\d+)\]\[\d+,\d+\]\s+visible=true", display)
    bottom_edge = int(nav.group(1)) if nav and int(nav.group(1)) > 0 else rectangle(item)[3]
    targets = [node for node in item.iter("node") if label(node) == filename
               or node.get("resource-id", "").endswith((":id/icon_mime_lg", ":id/icon_mime"))]
    for target in [*targets, item]:
        left, top, right, bottom = rectangle(target)
        top, bottom = max(top, top_edge), min(bottom, bottom_edge)
        if bottom > top and right > left:
            x, y = (left + right) // 2, (top + bottom) // 2
            print(f"Selecting {filename} at ({x}, {y}) in visible bounds {(left, top, right, bottom)}", flush=True)
            adb("shell", "input", "tap", x, y)
            deadline = time.monotonic() + 25
            confirmed = False
            while time.monotonic() < deadline:
                visible = screen()
                picker = [node for node in visible if node.get("package", "").endswith("documentsui")]
                if not picker and any(node.get("package") == package for node in visible):
                    return original_pid
                if not confirmed and any(label(node) == "1 selected" for node in picker):
                    action = next((node for node in picker if label(node) in ("Select", "Open")
                                   and node.get("enabled") == "true"), None)
                    if action is not None:
                        tap(action)
                        confirmed = True
            raise AssertionError(f"Document selection did not return to the player: {[label(n) for n in visible if label(n)]}")
    raise AssertionError(f"Document item {rectangle(item)} is outside the visible picker area {top_edge}..{bottom_edge}")


def color(expected, point=None):
    # The paused transport covers the center of the fixture. Verify both
    # unobscured sides of each solid frame and the exact subtitle position.
    points = [point] if point else [(32, 90), (288, 90)]
    deadline = time.monotonic() + 22
    while True:
        data = adb("exec-out", "screencap", "-p")
        (output / "screen.png").write_bytes(data)
        image = Image.open(io.BytesIO(data)).convert("RGB")
        scale = min(image.width / 320, image.height / 180)
        pixels = [image.getpixel((round(image.width / 2 + (x - 160) * scale),
                                  round(image.height / 2 + (y - 90) * scale))) for x, y in points]
        if all(abs(a - b) < 30 for pixel in pixels for a, b in zip(pixel, expected)):
            print("Tauri Android screen", image.size, pixels, flush=True)
            return
        if time.monotonic() > deadline:
            raise AssertionError(f"Expected {expected} at {points}, read {pixels}")
        time.sleep(0.25)


log = (output / "device.log").open("wb")
logger = subprocess.Popen(["adb", "logcat", "-T", "1", "-b", "all", "-s", "ActivityManager:I",
                           "ActivityTaskManager:I", "AndroidRuntime:E", "lowmemorykiller:I", "am_kill:I",
                           "am_proc_died:I", "libc:F", "DEBUG:F", "chromium:W", "cr_AccessibilityState:I", "Tauri:V", "Tauri/Plugin:V",
                           "MMPlayback:I", "MMControls:I"], stdout=log)
checking_reader = False
host_gone = False
watcher = watch_emulator(output)
try:
    install_apk(apk, package)
    (output / "webview-provider.txt").write_bytes(adb("shell", "dumpsys", "webviewupdate"))
    (output / "memory-before-launch.txt").write_bytes(adb("shell", "cat", "/proc/meminfo"))
    adb("push", fixture, "/sdcard/Download/" + filename)
    adb("shell", "am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE",
        "-d", "file:///sdcard/Download/MediaManager%20Colors.mkv")
    adb("shell", "wm", "user-rotation", "lock", "0")
    adb("shell", "am", "start", "-W", "-n", package + "/.MainActivity")
    # Leaving a NOSENSOR launcher can restore the rotation saved for the previous landscape activity.
    # Lock the foreground activity before UIAutomation saves its rotation and starts reading touch coordinates.
    adb("shell", "wm", "user-rotation", "lock", "0")
    deadline = time.monotonic() + 15
    stable = 0
    while stable < 2:
        with Image.open(io.BytesIO(adb("exec-out", "screencap", "-p"))) as image:
            stable = stable + 1 if image.height > image.width else 0
        if time.monotonic() > deadline:
            raise AssertionError("The Android phone did not settle into portrait before document selection")
        time.sleep(0.25)
    original_pid = choose(reclaim_process=True)
    color((0, 255, 0))
    player_pid = adb("shell", "pidof", "-s", package).decode().strip()
    assert player_pid.isdecimal() and player_pid != original_pid, (original_pid, player_pid)
    print(f"Recovered the system document in a recreated player process ({original_pid} -> {player_pid})", flush=True)
    pause_playback(seconds=45)
    find("Play")
    find(filename)
    color((0, 255, 0))
    stop_by_touch("fresh")

    assert choose() == player_pid, "The player process changed between documents"
    pause_playback()
    find("Play")
    find(filename)
    color((0, 255, 0))
    direct_tracks = any(label(node) == "Audio and subtitles" for node in screen())
    if not direct_tracks:
        tap(find("Playback settings"))
    tap(find("Audio and subtitles"))
    expand = find("Expand panel")
    compact_height = track_panel_height("Expand panel")
    emulator_status("expanding the track panel")
    tap(expand)
    emulator_status("track panel expansion sent")
    find("Reduce panel")
    expanded_height = track_panel_height("Reduce panel")
    assert expanded_height > compact_height, (compact_height, expanded_height)
    print(f"Track panel grew from {compact_height} to {expanded_height} pixels", flush=True)
    track = find("Audio track Main · English")
    emulator_status("expanded track controls available")
    tap(track)
    find("Commentary · French")
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    # The system callback should dismiss just the listbox, keeping playback and the settings drawer.
    tap(find("Audio track Main · English"))
    tap(find("Commentary · French"))
    find("Audio track Commentary · French")
    # A container's preferred subtitle depends on the system language. Pick the other track explicitly.
    initial = next(n for n in screen() if label(n).startswith("Subtitle track ") and n.get("clickable") == "true")
    tap(initial)
    tap(find("Right · French"))
    find("Subtitle track Right · French")
    # System Back retraces the actual path, including settings only on compact screens.
    adb("shell", "input", "keyevent", "KEYCODE_BACK")
    if not direct_tracks:
        find("Playback statistics")
        adb("shell", "input", "keyevent", "KEYCODE_BACK")
    find(filename)
    color((0, 0, 255), point=(240, 32))
    tap(find("Seek"), 0.72)
    color((255, 0, 255))
    replace_renderer(touch=True)
    color((255, 0, 255))
    color((0, 0, 255), point=(240, 32))
    restored_seek = find("Seek", reveal_controls=True)
    assert restored_seek.get("enabled") == "true" and restored_seek.get("class") == "android.widget.SeekBar"
    restored_play = find("Play", reveal_controls=True)
    assert restored_play.get("enabled") == "true" and restored_play.get("clickable") == "true"
    # Check the restored strip separately. A usable timeline does not imply
    # that the title and file actions were published to accessibility services.
    find(filename)
    for action in ("Stop playback", "Open file", "Playback settings"):
        control = find(action)
        assert control.get("clickable") == "true" and control.get("enabled") == "true", action
    # Attach a persistent reader after the new renderer and its paused controls
    # are already visible. Keep UIAutomator disconnected during this check.
    with playback_screen_reader():
        result = check_controls(activate=False)
        assert result == "OK", f"Late screen reader could not focus the restored controls: {result}"
    wait_for_touch_exploration(False)
    tap(find("Seek", reveal_controls=True), 0.18)
    color((0, 255, 0))
    stop_by_touch("restored")

    checking_reader = True
    with (output / "reader-playback.txt").open("w", encoding="utf-8") as record:
        for stage in ("fresh", "restored"):
            verify_reader_playback(stage, record)
    print("The system screen reader stopped playback on both fresh and restored WebViews", flush=True)
except Exception:
    # Keep the triggering operation even if the device is no longer reachable
    # for post-failure dumps or the final force-stop.
    (output / "first-failure.txt").write_text(traceback.format_exc(), encoding="utf-8")
    host_gone = emulator_status("phone interaction failed") == "exited"
    if host_gone:
        print("The emulator exited before device diagnostics", flush=True)
        raise
    (output / "memory-after-failure.txt").write_bytes(adb("shell", "cat", "/proc/meminfo"))
    (output / "storage.txt").write_bytes(adb("shell", "df", "-h", "/data", "/data/local/tmp"))
    (output / "failure.png").write_bytes(adb("exec-out", "screencap", "-p"))
    (output / "failure-accessibility.txt").write_bytes(adb("shell", "dumpsys", "accessibility"))
    (output / "display.txt").write_bytes(adb("shell", "dumpsys", "window", "displays"))
    (output / "input.txt").write_bytes(adb("shell", "dumpsys", "input"))
    last_anr = adb("shell", "dumpsys", "activity", "lastanr")
    (output / "last-anr.txt").write_bytes(last_anr)
    for application in (package, "com.google.android.documentsui"):
        report = adb("shell", "dumpsys", "activity", "exit-info", application)
        (output / (application + "-exit.txt")).write_bytes(report)
        print(report.decode(errors="replace")[-3500:])
        if application == package and (b"(ANR)" in report or package.encode() in last_anr):
            traces = adb("shell", "dumpsys", "dropbox", "--print", "data_app_anr").decode(errors="replace")
            sections = re.split(r"(?m)(?=^={10,}$)", traces)
            relevant = [entry for entry in sections if re.search(r"(?m)^Process: " + re.escape(package) + r"\s*$", entry)]
            (output / "anr-traces.txt").write_text("\n".join(relevant), encoding="utf-8")
            for entry in relevant:
                main = re.search(r'(?ms)^"main"[^\n]*\n.*?(?=\n\s*\n)', entry)
                if main:
                    print(main[0][:6000], flush=True)
    if checking_reader:
        try:
            compare_reader_buttons()
        except (AssertionError, OSError, subprocess.SubprocessError) as error:
            print(f"Could not complete the screen reader comparison: {error}", flush=True)
    raise
finally:
    watcher.set()
    logger.terminate()
    logger.wait(timeout=10)
    log.close()
    if not host_gone:
        adb("shell", "am", "force-stop", package)
