"""Observe the public Google Accounts page from the packaged Android browser. Never sign in."""
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from urllib.parse import urlsplit
import xml.etree.ElementTree as ET

from PIL import Image

PACKAGE = "dev.mediamanager.client"
ENTRY = "https://accounts.google.com/ServiceLogin?hl=en"
DUMP = "/data/local/tmp/mm-app-screen.xml"


def adb(*args):
    return subprocess.check_output(["adb", *map(str, args)], timeout=30)


def bounds(node):
    return tuple(map(int, re.findall(r"-?\d+", node.get("bounds", ""))))


def labels(node):
    return [node.get(k, "") for k in ("text", "content-desc", "hint")]


def screen():
    adb("shell", "rm", "-f", DUMP)
    adb("shell", "uiautomator", "dump", DUMP)
    data = adb("exec-out", "cat", DUMP)
    return [n for n in ET.fromstring(data).iter("node") if n.get("package") == PACKAGE]


def wait_for(predicate, description, seconds=45):
    print("Waiting for " + description, flush=True)
    nodes = []
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            nodes = screen()
            result = predicate(nodes)
            if result is not None:
                return result
        except (ET.ParseError, subprocess.CalledProcessError, subprocess.TimeoutExpired):
            pass  # The first layout and keyboard transitions can interrupt a hierarchy dump.
        time.sleep(0.5)
    # Keep layout diagnostics but never print page text, query strings or field contents.
    for n in nodes:
        if n.get("class") in ("android.widget.EditText", "android.webkit.WebView"):
            print(n.get("class"), bounds(n), "focused", n.get("focused"), flush=True)
    raise RuntimeError("Timed out waiting for " + description)


def control(nodes, label):
    for node in nodes:
        if label in labels(node) and node.get("enabled") == "true":
            x, y, right, bottom = bounds(node)
            if right > x and bottom > y:
                return node


def tap(node):
    x, y, right, bottom = bounds(node)
    adb("shell", "input", "tap", (x + right) // 2, (y + bottom) // 2)


def open_page(output):
    adb("shell", "am", "start", "-W", "-n", PACKAGE + "/.MainActivity")
    tap(wait_for(lambda nodes: control(nodes, "Browser"), "the Browser plugin"))
    address = wait_for(lambda nodes: control(nodes, "Search or enter an address"), "the empty address bar")
    if address.get("focused") != "true":
        tap(address)
    wait_for(lambda nodes: next((n for n in nodes if n.get("class") == "android.widget.EditText"
                                 and n.get("focused") == "true" and bounds(n)[1] == bounds(address)[1]), None),
             "focus in the app address bar")
    adb("shell", "input", "text", ENTRY)
    # Verify the complete address before submitting the browser form. No device input follows.
    def go(nodes):
        if any(n.get("class") == "android.widget.EditText" and n.get("text", "").split(", ")[0] == ENTRY for n in nodes):
            return control(nodes, "Go")
    submit = wait_for(go, "the verified Google Accounts address and Go button")
    (output / "browser.png").write_bytes(adb("exec-out", "screencap", "-p"))
    tap(submit)
    print("Opened the public sign-in page through the Browser plugin", flush=True)


def classify(path, text, editable):
    text = text.lower().replace("’", "'")
    if "net::err_" in text or "webpage not available" in text or "this site can't be reached" in text:
        return "network-error"
    if any(phrase in text for phrase in ("this browser or app may not be secure", "use a supported browser",
                                         "browser is not supported", "browser isn't supported", "disallowed_useragent",
                                         "this browser or app is not secure", "unsupported browser")):
        return "browser-restriction"
    if any(phrase in text for phrase in ("verify you're human", "unusual traffic", "i'm not a robot",
                                         "verify that you're not a robot", "verify it's you")):
        return "verification-challenge"
    if "rejected" in path.lower() or any(word in text for word in ("couldn't sign you in", "access blocked",
                                                                   "access denied", "you can't sign in")):
        return "sign-in-rejected"
    if editable and "email or phone" in text and "next" in text:
        return "identifier-form"
    return "inconclusive"


def observe():
    previous = None
    stable_since = 0
    last = None

    def inspect(nodes):
        nonlocal previous, stable_since, last
        # The URL is read from the app toolbar. Only inspect the separate, unprivileged WebView below it.
        address = next((n for n in nodes if n.get("class") == "android.widget.EditText"
                        and n.get("text", "").startswith("https://accounts.google.com/")), None)
        if address is None:
            return
        path = urlsplit(address.get("text")).path
        views = [n for n in nodes if n.get("class") == "android.webkit.WebView"
                 and bounds(n)[1] >= bounds(address)[3] and bounds(n)[3] - bounds(n)[1] > 100]
        if not views:
            return
        page = max(views, key=lambda n: len(list(n.iter("node"))))
        content = list(page.iter("node"))
        text = " ".join(s for n in content for s in labels(n) if s)
        editable = any(n.get("class") == "android.widget.EditText" and n.get("enabled") == "true" for n in content)
        result = classify(path, text, editable)
        last = (result, path, bounds(page))
        if last != previous:
            previous, stable_since = last, time.monotonic()
        # Allow late navigation and dynamically inserted warnings to replace the first paint.
        if result != "inconclusive" and time.monotonic() - stable_since >= 6:
            return last

    try:
        return wait_for(inspect, "a stable Google Accounts page", 60)
    except RuntimeError:
        if last is None:
            raise
        return "inconclusive", last[1], last[2]


def main(output):
    if os.getenv("GITHUB_ACTIONS") != "true" or not adb("get-serialno").startswith(b"emulator-"):
        raise RuntimeError("Run only in the disposable GitHub Actions emulator")
    output.mkdir(parents=True, exist_ok=True)
    provider = adb("shell", "dumpsys", "webviewupdate").decode()
    version = next((line.strip() for line in provider.splitlines() if "Current WebView package" in line), "Unknown")
    print(version, flush=True)
    try:
        open_page(output)
        outcome, path, rect = observe()
        # Only the public landing page. Exclude the address bar, query parameters and all device logs.
        screenshot = Image.open(io.BytesIO(adb("exec-out", "screencap", "-p")))
        screenshot.crop(rect).save(output / "page.png")
        report = {"result": outcome, "origin": "https://accounts.google.com", "path": path,
                  "webview": version, "android": adb("shell", "getprop", "ro.build.version.release").decode().strip(),
                  "commit": os.environ["GITHUB_SHA"], "accountSubmitted": False}
        (output / "result.json").write_text(json.dumps(report, indent=2) + "\n")
        print(json.dumps(report))
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as summary:
            print(f"Google Accounts landing page **{outcome}** on Android {report['android']}.", file=summary)
            print(f"\n{version}\n\nNo account details were entered. Only the initial page was checked.", file=summary)
        if outcome != "identifier-form":
            raise RuntimeError("Google Accounts landing page result: " + outcome)
    finally:
        adb("shell", "am", "force-stop", PACKAGE)
        adb("shell", "rm", "-f", DUMP)


if __name__ == "__main__":
    main(Path(sys.argv[1]))
