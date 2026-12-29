import io
import json
import re
import subprocess
import sys
import time
from pathlib import Path

from PIL import Image
from android_install import install_apk

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
package = "dev.mediamanager.surfacetest"
decoded_palette = json.loads((Path(sys.argv[2]).parent / "pressure-palette.json").read_text())


def adb(*args):
    command = ["adb", *args]
    if args[:2] == ("logcat", "-d") or args in {
        ("shell", "pm", "list", "features"),
        ("shell", "cat", "/proc/meminfo"),
        ("shell", "getprop", "ro.build.fingerprint"),
    }:
        # An ADB transport reset may interrupt a read even though the same
        # emulator is still running. Never replay input events or clear logs.
        try:
            return subprocess.check_output(command, timeout=30, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as error:
            disconnected = re.fullmatch(rb"adb: device (?:'emulator-\d+' not found|offline)", error.stderr.strip())
            # A reset can end both package discovery and logcat with 255 and
            # no diagnostic. Discard all bytes and require a fresh successful
            # read from the same ANDROID_SERIAL. A second failure is fatal.
            incomplete = error.returncode == 255 and not error.stderr.strip()
            if not disconnected and not incomplete:
                sys.stderr.buffer.write(error.stderr)
                raise
            print("Rechecking the TV emulator before reading", *args[:3],
                  f"(status {error.returncode}, {len(error.output)} discarded bytes)", flush=True)
            subprocess.run(["adb", "wait-for-device"], check=True, timeout=30)
    return subprocess.check_output(command, timeout=30)


def finish_activity(log, *filters):
    try:
        (out / log).write_bytes(adb("logcat", "-d", *filters))
    finally:
        adb("shell", "am", "force-stop", package)


def capture_frame():
    # ADB can end the PNG stream mid-chunk while the emulator switches surfaces.
    # Only complete frames participate in the pixel and mask comparisons.
    for attempt in range(3):
        data = adb("exec-out", "screencap", "-p")
        try:
            with Image.open(io.BytesIO(data)) as frame:
                frame.verify()
            with Image.open(io.BytesIO(data)) as frame:
                return data, frame.convert("RGB")
        except (OSError, SyntaxError) as error:
            if attempt == 2:
                raise
            print(f"Retrying incomplete Android capture ({len(data)} bytes): {error}", flush=True)
            time.sleep(.15)


def playback_history():
    lines = adb("logcat", "-d", "-s", "MMTv:I", "-v", "raw").decode(errors="replace").splitlines()
    return [json.loads(line) for line in lines if line.startswith("{")]


def compare_surface_colors(name, image):
    def copies():
        return [line for line in adb("logcat", "-d", "-s", "MMTvPixels:I", "-v", "raw").splitlines() if line.startswith(b"[")]

    before = len(copies())
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        adb("shell", "input", "keyevent", "KEYCODE_INFO")
        time.sleep(0.25)
        frames = copies()
        if len(frames) > before:
            samples = json.loads(frames[-1])
            assert len(samples) == 5 and all(len(pixel) == 3 for pixel in samples), samples
            screen = [image.getpixel((image.width * x // 10, image.height // 2)) for x in (1, 3, 5, 7, 9)]
            report = {"decodedBt709": decoded_palette, "surfacePixelCopy": samples, "systemScreenshot": screen}
            (out / (name + "-palette.json")).write_text(json.dumps(report, indent=2) + "\n")
            print(name, report, flush=True)
            return report
    raise AssertionError(f"No SurfaceView pixels for {name}")


def system_color_reference():
    adb("logcat", "-c")
    adb("shell", "am", "start", "-W", "-n", package + "/.TvOutputActivity",
        "--ez", "pressure", "true", "--ez", "systemReference", "true")
    deadline = time.monotonic() + 30
    try:
        while time.monotonic() < deadline:
            if b"Paused reference at 40 seconds: 1280x720" in adb("logcat", "-d", "-s", "MMTvReference:I", "-v", "raw"):
                data, image = capture_frame()
                pixel = image.getpixel((image.width // 2, image.height // 2))
                if pixel[1] > 170:
                    (out / "system-pressure.png").write_bytes(data)
                    compare_surface_colors("system-pressure", image)
                    (out / "system-pressure-layers.txt").write_bytes(adb("shell", "dumpsys", "SurfaceFlinger"))
                    print("Android VideoView reference on the same BT.709 input:", pixel, flush=True)
                    return pixel
            time.sleep(0.25)
        raise AssertionError("Android VideoView did not present the reference movie")
    finally:
        (out / "system-pressure.log").write_bytes(adb("logcat", "-d", "-s", "MMTvReference:I", "MediaCodec:I", "CCodec:D"))
        adb("shell", "am", "force-stop", package)

def assert_source_colors(palette):
    for location in ("surfacePixelCopy", "systemScreenshot"):
        assert all(max(abs(x - y) for x, y in zip(actual, expected)) < 30
                   for actual, expected in zip(palette[location], decoded_palette)), palette


def check_mask_playback():
    adb("logcat", "-c")
    adb("shell", "am", "start", "-W", "-n", package + "/.TvOutputActivity", "--ez", "mask", "true")

    def pose(name, seconds, decoder, left, right, direct=False):
        deadline = time.monotonic() + 40
        state = None
        counts = None
        while time.monotonic() < deadline:
            states = playback_history()
            state = states[-1] if states else None
            if (state and state.get("paused") and abs(state["time"] - seconds) < 0.1
                and state["statistics"].get("hardwareDecoder") == decoder
                and state["statistics"].get("output") == ("mediacodec_embed" if direct else "gpu-next")
                and bool(state["videoMaskProviders"]) != direct):
                data, image = capture_frame()
                # Sample the middle of the glyph strip on either side of the known silhouette.
                counts = []
                for x in (0.30, 0.70):
                    region = image.crop((int((x - .025) * image.width), int(.49 * image.height),
                                         int((x + .025) * image.width), int(.52 * image.height)))
                    coverage = sum(r > 160 and b > 160 and g < 75 for r, g, b in region.getdata())
                    counts.append(coverage / (region.width * region.height))
                if all(value > .25 if ink else value < .02 for value, ink in zip(counts, (left, right))):
                    (out / (name + ".png")).write_bytes(data)
                    print(name, decoder, seconds, counts, flush=True)
                    return
            time.sleep(.25)
        raise AssertionError(f"{name}: {state}, glyph coverage {counts}")

    try:
        pose("mask-off", 1, "mediacodec-copy", False, False)
        adb("shell", "input", "keyevent", "KEYCODE_M")
        pose("mask-person-left", 1, "mediacodec", False, True)
        adb("shell", "input", "keyevent", "KEYCODE_DPAD_RIGHT")
        pose("mask-person-right", 3, "mediacodec", True, False)
        adb("shell", "input", "keyevent", "KEYCODE_C")
        pose("mask-decoder-restored", 3, "mediacodec-copy", False, False)
        adb("shell", "input", "keyevent", "KEYCODE_M")
        pose("mask-reselected", 3, "mediacodec", True, False)
        adb("shell", "input", "keyevent", "KEYCODE_DPAD_CENTER")
        pose("mask-direct", 3, "mediacodec", False, False, direct=True)
        adb("shell", "input", "keyevent", "KEYCODE_M")
        assert b"Direct output rejected mask configuration" in adb("logcat", "-d", "-s", "MMTv:I")
    finally:
        finish_activity("foreground-mask.log")


def observe(name, predicate, expected, caption=None, tolerance=30, check_marker=False, advancing=None):
    started = time.monotonic()
    deadline = started + 35
    furthest = 0
    last = None
    pixel = None
    marker = None
    counts = None
    data = None
    while time.monotonic() < deadline:
        states = playback_history()
        if states:
            last = states[-1]
        # The 120 fps stress movie deliberately overloads the emulated GPU.
        # Allow extra rendering time only while this movie's clock advances
        # toward the sample. A frozen output or a wrong pixel earns no time.
        if advancing and last and last.get("title") == advancing[0] and not last.get("paused"):
            position = last.get("time", 0)
            if isinstance(position, (int, float)) and furthest < position < advancing[1]:
                furthest = position
                deadline = min(started + 70, max(deadline, time.monotonic() + 10))
        if last and predicate(last):
            data, image = capture_frame()
            pixel = image.getpixel((image.width // 2, image.height // 2))
            marker = image.getpixel((image.width * 7 // 8, image.height // 2))
            region = image.crop((image.width // 10, image.height // 10, image.width // 2, image.height // 2))
            colors = list(region.resize((80, 45)).getdata())
            counts = {"yellow": sum(r > 160 and g > 160 and b < 80 for r, g, b in colors),
                      "cyan": sum(r < 80 and g > 160 and b > 160 for r, g, b in colors)}
            subtitles_match = caption is None or (max(counts.values()) == 0 if caption == "clear"
                                                  else counts[caption] >= 40 and min(counts.values()) == 0)
            target = expected(last) if callable(expected) else expected
            if subtitles_match and (not check_marker or min(marker) > 225) and all(abs(a - b) < tolerance for a, b in zip(pixel, target)):
                (out / (name + ".png")).write_bytes(data)
                print(name, image.size, pixel, counts, last, flush=True)
                return last
        time.sleep(0.35)
    if data:
        (out / (name + "-mismatch.png")).write_bytes(data)
    (out / (name + "-layers.txt")).write_bytes(adb("shell", "dumpsys", "SurfaceFlinger"))
    (out / (name + "-codecs.txt")).write_bytes(adb("shell", "dumpsys", "media.codec"))
    raise AssertionError(f"{name}: last state {last}, center pixel {pixel}, marker {marker}, subtitle pixels {counts}")


try:
    features = adb("shell", "pm", "list", "features").decode()
    assert "android.software.leanback" in features
    mem = adb("shell", "cat", "/proc/meminfo").decode()
    kb = int(re.search(r"^MemTotal:\s+(\d+)", mem, re.M)[1])
    assert 1024 * 1024 <= kb <= 2 * 1024 * 1024, kb
    print("Android TV", adb("shell", "getprop", "ro.build.fingerprint").decode().strip(), kb, "KiB RAM", flush=True)
    install_apk(sys.argv[2], package)
    check_mask_playback()
    adb("logcat", "-c")
    adb("shell", "am", "start", "-W", "-n", package + "/.TvOutputActivity")
    gpu = observe("gpu", lambda s: s.get("outputMode") == "gpu" and s["statistics"].get("output") == "gpu-next"
                  and 0.1 < s["time"] < 29, (0, 255, 0), "yellow")
    assert gpu["statistics"]["subtitleTrack"] == 1, gpu
    assert gpu["videoMaskProviders"], gpu
    adb("shell", "input", "keyevent", "KEYCODE_A")
    def ac3_pcm(state):
        stats = state["statistics"]
        return (stats.get("audioCodec") == "ac3" and stats.get("audioOutput") in ("aaudio", "audiotrack")
                and stats.get("audioFormat") in ("float", "s16", "s32"))
    pcm = observe("ac3-pcm", lambda s: ac3_pcm(s) and s["time"] > gpu["time"], (0, 255, 0), "yellow")
    print("AC-3 on the emulator speaker route", pcm["statistics"], flush=True)
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_CENTER")
    direct = observe("direct", lambda s: s.get("outputMode") == "direct" and s["statistics"].get("output") == "mediacodec_embed"
                     and s["statistics"].get("hardwareDecoder") == "mediacodec" and ac3_pcm(s)
                     and s["time"] > pcm["time"], (0, 255, 0), "yellow")
    assert direct["title"] == gpu["title"] and abs(direct["duration"] - 60) < 0.2
    assert not direct["videoMaskProviders"], direct
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_RIGHT")
    observe("direct-seek", lambda s: s["paused"] and abs(s["time"] - 40) < 0.1
            and abs((s["statistics"].get("videoPts") or 0) - 40) < 0.1
            and s["statistics"].get("output") == "mediacodec_embed", (255, 0, 255), "cyan")
    def toggle_subtitles(position, color, ink):
        for cycle in range(3):
            for caption, track in (("clear", None), (ink, 1)):
                adb("shell", "input", "keyevent", "KEYCODE_S")
                observe(f"direct-{position}-{cycle}-{caption}",
                        lambda s: s["paused"] and not s["buffering"] and abs(s["time"] - position) < 0.1
                        and s["statistics"].get("output") == "mediacodec_embed"
                        and s["statistics"].get("subtitleTrack") == track, color, caption, check_marker=True)
    toggle_subtitles(40, (255, 0, 255), "cyan")
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_LEFT")
    observe("direct-start", lambda s: s["paused"] and not s["buffering"] and abs(s["time"]) < 0.1
            and s["statistics"].get("output") == "mediacodec_embed"
            and s["statistics"].get("subtitleTrack") == 1, (0, 255, 0), "yellow")
    toggle_subtitles(0, (0, 255, 0), "yellow")
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_RIGHT")
    observe("direct-seek-restored", lambda s: s["paused"] and abs(s["time"] - 40) < 0.1
            and s["statistics"].get("output") == "mediacodec_embed", (255, 0, 255), "cyan")
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_CENTER")
    observe("gpu-restored", lambda s: s["paused"] and abs(s["time"] - 40) < 0.1
            and s["statistics"].get("output") == "gpu-next", (255, 0, 255), "cyan")
    adb("shell", "input", "keyevent", "KEYCODE_MEDIA_STOP")
    observe("stopped", lambda s: s["title"] is None and s["time"] == 0, (0, 0, 0), "clear")
    adb("shell", "am", "force-stop", package)
    (out / "transport.log").write_bytes(adb("logcat", "-d", "-s", "MMTv:V", "MMPlayback:V", "MediaCodec:I"))
    system_pixel = system_color_reference()
    adb("logcat", "-c")
    adb("shell", "am", "start", "-W", "-n", package + "/.TvOutputActivity", "--ez", "pressure", "true")
    stress_title = "Television pressure.mp4"
    sample_at = 12
    observed = observe("high-rate-output", lambda s: s.get("title") == stress_title and s.get("outputMode") == "auto"
                       and s["time"] >= sample_at and s["statistics"].get("output") in ("mediacodec_embed", "gpu-next"),
                       decoded_palette[2], advancing=(stress_title, sample_at))
    # A busy television can leave GPU output before the first screencap returns.
    assert abs(observed["statistics"]["sourceFps"] - 120) < 0.01, observed
    gpu_times = [s["time"] for s in playback_history() if s.get("title") == stress_title
                 and s["statistics"].get("output") == "gpu-next"
                 and s["statistics"].get("hardwareDecoder") == "mediacodec-copy" and s["time"] > 0]
    assert len(gpu_times) >= 2 and max(gpu_times) > min(gpu_times), gpu_times
    policy_log = adb("logcat", "-d", "-s", "MMPlayback:I", "-v", "raw").decode(errors="replace")
    changed = "GPU dropped frames in two consecutive windows" in policy_log
    print("Automatic transition requested on the 120 fps source:", changed, "observed output:", observed["statistics"], flush=True)
    with Image.open(out / "high-rate-output.png").convert("RGB") as image:
        automatic = compare_surface_colors("automatic-output", image)
    assert_source_colors(automatic)
    if changed:
        assert "Automatic surface comparison:" in policy_log, policy_log
        if max(abs(x - y) for x, y in zip(system_pixel, decoded_palette[2])) >= 30:
            assert observed["statistics"]["output"] == "gpu-next" and observed.get("outputNotice") == "color-mismatch", observed
    else:
        assert observed["statistics"]["output"] == "gpu-next"
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_UP")
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_RIGHT")
    gpu = observe("high-rate-manual-gpu", lambda s: s.get("outputMode") == "gpu" and s["paused"]
            and abs(s["time"] - 40) < 0.1 and s["statistics"].get("output") == "gpu-next", (0, 255, 0))
    assert gpu["title"] == stress_title and "outputNotice" not in gpu, gpu
    with Image.open(out / "high-rate-manual-gpu.png").convert("RGB") as image:
        assert_source_colors(compare_surface_colors("manual-gpu", image))
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_CENTER")
    manual = observe("high-rate-manual-direct", lambda s: s.get("outputMode") == "direct" and s["paused"]
            and abs(s["time"] - 40) < 0.1 and s["statistics"].get("output") == "mediacodec_embed", system_pixel, tolerance=4)
    assert manual["title"] == stress_title and manual["duration"] == gpu["duration"] and "outputNotice" not in manual, manual
    with Image.open(out / "high-rate-manual-direct.png").convert("RGB") as image:
        direct = compare_surface_colors("manual-direct", image)
    platform = json.loads((out / "system-pressure-palette.json").read_text())
    for location in ("surfacePixelCopy", "systemScreenshot"):
        assert all(max(abs(x - y) for x, y in zip(actual, expected)) < 4
                   for actual, expected in zip(direct[location], platform[location])), (location, direct, platform)
    adb("shell", "input", "keyevent", "KEYCODE_DPAD_DOWN")
    restored = observe("high-rate-auto-restored", lambda s: s.get("outputMode") == "auto" and s["paused"]
            and abs(s["time"] - 40) < 0.1 and s["statistics"].get("output") == "gpu-next", (0, 255, 0))
    assert restored["title"] == stress_title and restored["duration"] == gpu["duration"], restored
    assert restored.get("outputNotice") == observed.get("outputNotice"), restored
    with Image.open(out / "high-rate-auto-restored.png").convert("RGB") as image:
        assert_source_colors(compare_surface_colors("restored-output", image))
    adb("shell", "input", "keyevent", "KEYCODE_MEDIA_STOP")
    observe("high-rate-document-closed", lambda s: s["title"] is None and s["time"] == 0, (0, 0, 0), "clear")
    assert b"Released the television document after switching outputs" in adb("logcat", "-d", "-s", "MMTv:I")
finally:
    finish_activity("device.log", "-s", "MMTv:V", "MMPlayback:V", "MediaCodec:I", "CCodec:D",
                    "CCodecConfig:D", "SurfaceUtils:D", "AndroidRuntime:E", "DEBUG:F")
