"""Exercise the installed GTK WebView and mpv together on a composited X11 desktop."""
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Thread

from PIL import ImageGrab
from Xlib.display import Display

from linux_core import watch_dump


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
    # Sample the decoded frame beside the play and seek buttons.
    return ImageGrab.grab().getpixel((x + w // 4, y + h // 2))[:3]

def green_pixel():
    p = pixel()
    return p if p[1] > 170 and max(p[0], p[2]) < 65 else None


def magenta_pixel():
    p = pixel()
    return p if min(p[0], p[2]) > 150 and p[1] < 65 else None


def visible_page_fraction():
    # Sample inside the solid page, excluding the title bar and the address bar.
    x, y, w, h = geometry()
    image = ImageGrab.grab((x + 8, y + 118, x + w - 8, y + h - 8)).convert("RGB")
    points = [image.getpixel((i, j)) for i in range(0, image.width, 8) for j in range(0, image.height, 8)]
    return sum(min(r, b) > 150 and g < 65 for r, g, b in points) / len(points)


def painted_pause():
    # playback_status sets the title before React receives the clock. The
    # compositor can already show a green frame under a transparent WebView.
    # Require both white bars of the 27px pause glyph in the second button.
    x, y, _, h = geometry()
    image = ImageGrab.grab()
    area = image.crop((x + 60, y + h - 54, x + 104, y + h - 10)).convert("RGB")
    columns = [i for i in range(area.width)
               if sum(min(area.getpixel((i, j))) > 180 for j in range(area.height)) >= 8]
    if len(columns) < 4:
        return False
    if not any(3 <= columns[i] - columns[i - 1] <= 12 for i in range(2, len(columns) - 1)):
        return False
    directory = Path(".test-output")
    directory.mkdir(exist_ok=True)
    image.save(directory / "native-before-pause.png")
    return True


def click(x_fraction=None, *, left=None, right=None, offset=36, ready=None):
    x, y, w, h = geometry()
    cx = x + (left if left is not None else w - right if right else round(w * x_fraction))
    command("xdotool", "mousemove", "--sync", str(cx), str(y + h - offset))
    if ready:
        # A first move can land before WebKit has subscribed to pointer
        # events. Keep moving within the button until both bars are visible.
        next_move = time.monotonic() + 0.6
        delta = 3

        def visible():
            nonlocal next_move, delta
            if ready():
                return True
            if time.monotonic() >= next_move:
                command("xdotool", "mousemove", "--sync", str(cx + delta), str(y + h - offset))
                delta = -delta
                next_move = time.monotonic() + 0.6
            return False

        wait_for("The WebView did not paint the pause button above mpv", visible)
    else:
        time.sleep(0.15)
    command("xdotool", "click", "1")


class Page(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if (self.path != "/echo" or body != b"browser" or self.headers.get("X-Requested-With") != "XMLHttpRequest"
                or "login=local" not in self.headers.get("Cookie", "")):
            self.send_error(400)
            return
        self.server.agents.append(self.headers.get("User-Agent", ""))
        self.send_response(204)
        self.end_headers()

    def do_GET(self):
        if self.path in self.server.display_events:
            if self.path == "/rejected-fullscreen":
                print("WebKit fullscreen denial:", self.headers.get("X-Display-Detail", "")[:384], flush=True)
            self.server.display_events[self.path].set()
            self.send_response(204)
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            return
        if self.path in ["/start", "/child", "/mm-control.js", "/mm-advert.js"]:
            self.server.agents.append(self.headers.get("User-Agent", ""))
            self.server.languages.append(self.headers.get("Accept-Language", ""))
        if self.path == "/events":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b"data: first\n\n")
            self.wfile.flush()
            # The second event is withheld until the user script has actually
            # consumed the first chunk through the native HTTP bridge.
            if self.server.first.wait(8):
                self.wfile.write(b"data: last\n\n")
            return
        if self.path == "/received":
            self.server.first.set()
            self.send_response(204)
            self.end_headers()
            return
        if self.path in ["/mm-control.js", "/mm-advert.js"]:
            value = "control" if self.path == "/mm-control.js" else "advert"
            self.server.scripts.append(value)
            data = f"window.{value} = true;".encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/javascript")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        if self.path == "/download" and "login=local" in self.headers.get("Cookie", ""):
            first = not self.server.holding_download.is_set()
            data = self.server.first_file if first else b"authenticated response"
            self.send_response(200)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", 'attachment; filename="signed.bin"')
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            if first:
                self.wfile.write(data[:-1])
                self.wfile.flush()
                self.server.holding_download.set()
                if not self.server.finish_download.wait(60):
                    return
                data = data[-1:]
            self.wfile.write(data)
            return
        if self.path not in ["/start", "/child"]:
            self.send_error(404)
            return
        child = self.path == "/child"
        # A visible failure color also catches a script that never ran.
        html = """<!doctype html><title>Viewport</title>
        <body style="background:red"><a href="/child" target="_blank" style="position:fixed;inset:0"></a>
        <script src="/mm-control.js"></script><script src="/mm-advert.js"></script>
        <script>
        if (!('__TAURI_INTERNALS__' in window) && !('__TAURI__' in window) && !('ipc' in window)
            && navigator.language === 'en-GB' && navigator.languages.join(',') === 'en-GB,en'
            && navigator.userAgent === SERVER_AGENT
            && !/mediamanager|webview|tauri|wry[/]/i.test(navigator.userAgent)) {
            if (CHILD) {
                if (localStorage.marker === 'shared' && window.control && !!window.advert !== FILTERED
                    && !('GM' in window) && !('GM_xmlhttpRequest' in window) && !Object.keys(window).some(key => key.startsWith('_mm'))) {
                    if (!FILTERED) document.body.style.background = '#ff00ff';
                    else if (window.earlyScript) window.scriptDone.then(ok => {
                        if (ok) document.body.style.background = '#ff00ff';
                    }).catch(reason => fetch('/error?reason=' + encodeURIComponent(reason.message)));
                    else fetch('/error?reason=missing-early-script');
                }
                const link = document.querySelector('a');
                link.removeAttribute('target');
                link.href = '/download';
                link.download = 'signed.bin';
                link.style.right = '50%';
                const blob = link.cloneNode();
                blob.style.left = '50%';
                blob.style.right = '0';
                blob.download = 'chunks.bin';
                blob.href = URL.createObjectURL(new Blob(['first', new Uint8Array(131072), 'last']));
                document.body.appendChild(blob);
            } else {
                // A fullscreen body propagates its background to the root canvas, behind
                // WebKit's black backdrop. Paint the actual fullscreen element instead.
                const picture = document.createElement('div');
                picture.style.cssText = 'position:fixed;bottom:0;left:0;width:120px;height:60px;background:#00ff00';
                document.body.appendChild(picture);
                const full = document.createElement('button');
                full.textContent = 'Fullscreen';
                full.style.cssText = 'position:fixed;bottom:0;left:0;width:120px;height:60px;background:#1428f0;color:white';
                full.onmouseenter = () => { full.style.background = '#1446f0'; };
                full.onmouseleave = () => { full.style.background = '#1428f0'; };
                const state = () => ({
                    visible: document.visibilityState, focus: document.hasFocus(),
                    enabled: document.fullscreenEnabled ?? document.webkitFullscreenEnabled,
                    active: navigator.userActivation?.isActive, connected: picture.isConnected,
                    viewport: [innerWidth, innerHeight]
                });
                let press, click;
                const signal = (name, reason) => fetch('/' + name + '-fullscreen', {
                    cache: 'no-store',
                    headers: name === 'rejected' ? {
                        'X-Display-Detail': JSON.stringify({reason, press, click, now: state()}).replace(/[^ -~]/g, '?')
                    } : {}
                });
                full.onmousedown = e => {
                    if (e.isTrusted && e.button === 0) {
                        press = state();
                        // Keep the real X button down across a background script
                        // poll in the stress run, with no synthetic click or retry.
                        if (HOLD_PRESS) setTimeout(() => signal('pressed'), 550);
                        else signal('pressed');
                    }
                };
                full.onmouseup = e => { if (e.isTrusted && e.button === 0) signal('released'); };
                document.addEventListener('onfullscreenchange' in document ? 'fullscreenchange' : 'webkitfullscreenchange', () => {
                    signal((document.fullscreenElement || document.webkitFullscreenElement) ? 'entered' : 'left');
                });
                document.addEventListener('onfullscreenerror' in document ? 'fullscreenerror' : 'webkitfullscreenerror',
                    () => signal('rejected', 'fullscreenerror'));
                full.onclick = async e => {
                    if (!e.isTrusted) return;
                    click = state();
                    signal('clicked');
                    try {
                        if (document.fullscreenElement || document.webkitFullscreenElement)
                            await (document.exitFullscreen || document.webkitExitFullscreen).call(document);
                        else await (picture.requestFullscreen || picture.webkitRequestFullscreen).call(picture);
                    } catch (error) {
                        signal('rejected', error.name + ': ' + error.message);
                    }
                };
                picture.appendChild(full);
                localStorage.marker = 'shared';
                document.cookie = 'login=local; SameSite=Strict; Path=/';
                history.pushState({}, '', '/spa');
                fetch('/echo', {method:'POST', headers:{'X-Requested-With':'XMLHttpRequest'}, body:'browser'})
                    .then(r => { if (r.ok) document.body.style.background = '#00ff00'; });
            }
        }
        </script>""".replace("CHILD", json.dumps(child)).replace("FILTERED", json.dumps(self.server.filtered))
        html = html.replace("HOLD_PRESS", json.dumps(os.getenv("TRACE_DESKTOP_SHUTDOWN") == "1"))
        html = html.replace("SERVER_AGENT", json.dumps(self.headers.get("User-Agent", ""))).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(html)))
        self.end_headers()
        self.wfile.write(html)


def workspace_ready(typed=False):
    x, y, w, _ = geometry()
    screen = ImageGrab.grab()
    # The 34px address field is centered in the second toolbar row. Sample
    # beyond the local URL and either side of the Go arrow's dark shaft.
    def pixel(dx, dy):
        return screen.getpixel((x + w - dx, y + 72 + dy))[:3]

    field = all(16 <= channel <= 48 for dx in (100, 146) for dy in (-13, 0, 13)
                for channel in pixel(dx, dy))
    rounded_end = all(max(pixel(16, dy)) < 16 for dy in (-16, 16))
    button = all((min(pixel(29, dy)) > 200 if typed else max(pixel(29, dy)) < 48)
                 for dy in (-8, 8))
    return field and rounded_end and button


def exercise_workspace(close_in_workspace):
    with ThreadingHTTPServer(("127.0.0.1", 0), Page) as server:
        server.scripts = []
        server.agents = []
        server.languages = []
        server.filtered = False
        server.first = Event()
        server.first_file = b"first response" + bytes(131072) + b"!"
        server.holding_download = Event()
        server.finish_download = Event()
        server.display_events = {f"/{name}-fullscreen": Event() for name in
                                 ("pressed", "released", "clicked", "rejected", "entered", "left")}
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            # Use a local list on both visits. The default subscription should
            # be enabled without CI traffic to the public update service.
            database, = data_home.rglob("library.sqlite3")
            now = int(time.time() * 1000)
            rules = "! Title: AdGuard Base filter\n||ads.example.test^$script"
            with closing(sqlite3.connect(database)) as connection, connection:
                connection.execute("INSERT INTO plugin_storage VALUES (?, ?, ?, ?, ?)",
                                   ("web-browser", "default", "filter-subscriptions-v1",
                                    json.dumps({"adguard": {"body": rules, "updated": now}}), now))
                connection.execute("INSERT INTO plugin_storage VALUES (?, ?, ?, ?, ?)",
                                   ("host-browser", "web-preferences", "website-languages",
                                    json.dumps(["en-GB", "en"]), now))
            command("xdotool", "key", "Return")
            wait_for("Workspace address form did not open", workspace_ready)
            command("xdotool", "key", "ctrl+l")
            command("xdotool", "type", "--clearmodifiers", "--delay", "32", f"http://127.0.0.1:{server.server_port}/start")
            wait_for("Entering an address did not reveal the submit button", lambda: workspace_ready(typed=True))
            command("xdotool", "key", "Return")
            wait_for("Isolated WebKitGTK page did not render", green_pixel)
            command("xdotool", "windowsize", "--sync", window, "860", "510")
            wait_for("Child view did not resize with the workspace", lambda: geometry()[2:] == (860, 510) and green_pixel())
            def toggle_page(event):
                # The host can report its new geometry while WebKit is still displaying
                # the previous frame. Wait for the button at the resized bottom edge.
                def at_bottom(hovered=False):
                    x, y, _, h = geometry()
                    r, g, b = ImageGrab.grab().getpixel((x + 12, y + h - 12))[:3]
                    return r < 50 and g < 75 and b > 200 and (not hovered or g > 55)
                wait_for("Page fullscreen button did not follow the host size", at_bottom)
                x, y, _, h = geometry()
                # GTK can paint the resized widget before WebKit has updated
                # the hit target. Confirm the page received the pointer first.
                command("xdotool", "mousemove", str(x + 76), str(y + h - 26))
                wait_for("WebKit did not target the fullscreen button", lambda: at_bottom(hovered=True))
                signals = server.display_events
                for signal in signals.values():
                    signal.clear()
                # Wait for the actual child view to handle the press before
                # releasing it. Always release the X button even on failure.
                command("xdotool", "mousedown", "1")
                try:
                    wait_for("WebKit missed fullscreen press", signals["/pressed-fullscreen"].is_set)
                finally:
                    command("xdotool", "mouseup", "1")
                wait_for("WebKit missed fullscreen release", signals["/released-fullscreen"].is_set)
                wait_for("WebKit missed fullscreen click", signals["/clicked-fullscreen"].is_set)
                def changed():
                    assert not signals["/rejected-fullscreen"].is_set(), "WebKit rejected " + event
                    return signals[event].is_set()
                wait_for("WebKit did not signal " + event, changed)

            def browser_fullscreen():
                if "_NET_WM_STATE_FULLSCREEN" not in command("xprop", "-id", window, "_NET_WM_STATE"):
                    return False
                x, y, w, _ = geometry()
                top = ImageGrab.grab().getpixel((x + w // 2, y + 8))[:3]
                return top[1] > 170 and max(top[0], top[2]) < 65

            toggle_page("/entered-fullscreen")
            wait_for("Page fullscreen left an inset or failed to resize the host", browser_fullscreen)
            toggle_page("/left-fullscreen")
            wait_for("Page fullscreen failed to restore the prior host size",
                     lambda: geometry()[2:] == (860, 510) and green_pixel())
            x, y, w, h = geometry()
            command("xdotool", "mousemove", str(x + w // 2), str(y + h // 2), "click", "1")
            wait_for("Popup did not open in a child tab sharing the profile", magenta_pixel)
            assert not find_window("^Viewport$"), "A separate popup window escaped the workspace"
            # Hold the last byte while the same authenticated URL completes in
            # another transfer. A context-wide or URL-keyed callback mixes them.
            command("xdotool", "mousemove", str(x + w // 4), str(y + h // 2), "click", "1")
            wait_for("First download was never accepted",
                     lambda: server.holding_download.is_set() and any(
                         path.is_dir() and len(path.name) == 32 for path in downloads.rglob("*")))
            for name, pos, content in [("signed.bin", 1, b"authenticated response"), ("chunks.bin", 3, b"first" + bytes(131072) + b"last")]:
                command("xdotool", "mousemove", str(x + w * pos // 4), str(y + h // 2), "click", "1")
                wait_for("Missing engine download " + name,
                         lambda: any(path.read_bytes() == content for path in downloads.rglob(name)))
                assert len(list(downloads.rglob(name))) == 1, "Download routed to more than one tab"
            server.finish_download.set()
            wait_for("First transfer did not retain its own destination",
                     lambda: sorted(path.read_bytes() for path in downloads.rglob("signed.bin"))
                     == [b"authenticated response", server.first_file])
            assert not list(downloads.rglob("incoming.part")), "A completed transfer left partial data"
            # The last click was in the child WebKit view, not in the host toolbar.
            command("xdotool", "key", "ctrl+t")
            wait_for("New tab shortcut did not leave the focused web page",
                     lambda: not magenta_pixel() and workspace_ready())
            command("xdotool", "key", "ctrl+w")
            wait_for("Closing the new tab did not restore its opener", magenta_pixel)
            command("xdotool", "mousemove", str(x + 40), str(y + 26), "click", "1")
            wait_for("The workspace did not release its web surface", lambda: not workspace_ready() and not magenta_pixel())
            assert "advert" in server.scripts and "control" in server.scripts
            assert len(server.agents) >= 5 and len(set(server.agents)) == 1, server.agents
            agent = server.agents[0]
            assert server.languages and all(lang.lower().startswith("en-gb") for lang in server.languages), server.languages
            assert "AppleWebKit/" in agent and not re.search(r"webview|mediamanager|tauri|\bwry/", agent, re.I), agent
            rules += "\n/mm-advert.js$script"
            script = """// ==UserScript==
// @name Early streaming
// @match http://127.0.0.1/child
// @connect self
// @grant GM.xmlHttpRequest
// @run-at document-start
// ==/UserScript==
window.earlyScript = !window.control;
window.scriptDone = GM.xmlHttpRequest({url: '/events', onprogress(event) {
    if (event.responseText === 'data: first\\n\\n') fetch('/received');
}}).then(result => result.responseText === 'data: first\\n\\ndata: last\\n\\n');"""
            with closing(sqlite3.connect(database)) as connection, connection:
                connection.execute("INSERT OR REPLACE INTO plugin_storage VALUES (?, ?, ?, ?, ?)",
                                   ("web-browser", "default", "filter-subscriptions-v1",
                                    json.dumps({"adguard": {"body": rules, "updated": now}}), now))
                connection.execute("INSERT INTO plugin_storage VALUES (?, ?, ?, ?, ?)",
                                   ("web-browser", "scripts-default", "userscripts-v1",
                                    json.dumps({"exceptions": [], "scripts": [{"id": "a" * 32, "enabled": True,
                                                "code": script, "assets": [], "values": {}}]}), now))
                override = agent + " Mobile TestBrowser/1.0"
                connection.execute("INSERT OR REPLACE INTO plugin_storage VALUES (?, ?, ?, ?, ?)",
                                   ("web-browser", "web-default", "preferences",
                                    json.dumps({"siteVersion": "mobile", "mobileAgent": override}), now))
            server.filtered = True
            server.agents.clear()
            server.scripts.clear()
            command("xdotool", "key", "Return")
            wait_for("Reopening did not restore the child tab, profile and native rules", magenta_pixel)
            assert server.first.is_set(), "The page did not receive streaming script events"
            assert server.agents and set(server.agents) == {override}, server.agents
            assert "control" in server.scripts and "advert" not in server.scripts, server.scripts
            wait_for("The page did not fill its viewport", lambda: visible_page_fraction() > .95)
            command("xdotool", "mousemove", str(x + w // 4), str(y + h // 2), "click", "3")
            wait_for("Expected a local context menu with the page still visible",
                     lambda: .25 < visible_page_fraction() < .97)
            command("xdotool", "key", "Escape")
            wait_for("Escape did not dismiss the menu over the same page", lambda: visible_page_fraction() > .98)
            if close_in_workspace:
                return
            command("xdotool", "mousemove", str(x + 24), str(y + 26), "click", "1")
            wait_for("The workspace did not release the stage", lambda: not magenta_pixel())
        finally:
            server.finish_download.set()
            server.shutdown()


fixture = Path(sys.argv[2]).resolve()
close_in_workspace = sys.argv[3:] == ["--close-in-workspace"]
assert close_in_workspace or len(sys.argv) == 3, sys.argv
wait_for_desktop()
config = TemporaryDirectory()
data_home = Path(config.name) / "data"
data_home.mkdir()
downloads = Path(config.name) / "Downloads"
downloads.mkdir()
(Path(config.name) / "user-dirs.dirs").write_text(f'XDG_DOWNLOAD_DIR="{downloads}"\n')
launch = [sys.argv[1], "--software-gpu", str(fixture)]
if os.getenv("TRACE_DESKTOP_SHUTDOWN") == "1":
    launch = ["gdb", "--batch", "--nx", "--quiet", "--return-child-result",
              "-iex", "set auto-load off", "-x", str(Path(__file__).with_name("desktop-shutdown.gdb")),
              "--args", *launch]
process = subprocess.Popen(launch, env={
    **os.environ, "XDG_CONFIG_HOME": config.name, "XDG_DATA_HOME": str(data_home),
})
watcher = watch_dump(process.pid, Path(sys.argv[1]).resolve(),
                     lambda module: print("Desktop player fault in", module, flush=True),
                     lambda task: "main thread" if task.name == str(process.pid) else "worker thread")
try:
    window = wait_for("The React controls did not receive the native file", lambda: find_window(re.escape(fixture.name) + r" \| MediaManager$"))
    command("xdotool", "windowactivate", "--sync", window)
    green = wait_for("Transparent WebKitGTK did not reveal the native video", green_pixel)
    click(left=80, ready=painted_pause)
    wait_for("The on-screen pause button did not pause mpv", lambda: "(Paused)" in command("xdotool", "getwindowname", window))
    command("xdotool", "windowsize", "--sync", window, "660", "425")
    wait_for("The video surface did not follow the resized controls", lambda: geometry()[2:] == (660, 425) and green_pixel())
    click(x_fraction=0.68, offset=80)
    magenta = wait_for("Seeking from the WebView did not change the decoded picture", magenta_pixel)
    click(right=36)
    wait_for("The native window did not enter fullscreen", lambda: "_NET_WM_STATE_FULLSCREEN" in command("xprop", "-id", window, "_NET_WM_STATE"))
    wait_for("The native video did not follow fullscreen", magenta_pixel)
    command("xdotool", "key", "Escape")
    wait_for("Escape did not exit fullscreen", lambda: "_NET_WM_STATE_FULLSCREEN" not in command("xprop", "-id", window, "_NET_WM_STATE"))
    click(left=34, offset=geometry()[3] - 34)
    wait_for("Stop did not release the active file", lambda: command("xdotool", "getwindowname", window) == "MediaManager")
    exercise_workspace(close_in_workspace)
    print(json.dumps({"green": green, "afterSeek": magenta, "resized": [660, 425], "fullscreen": True,
                      "stopped": True, "closeInWorkspace": close_in_workspace}), flush=True)
finally:
    failed = sys.exc_info()[0] is not None
    if failed:
        directory = Path(".test-output")
        directory.mkdir(exist_ok=True)
        ImageGrab.grab().save(directory / "native-desktop.png")
        subprocess.run(["xdotool", "getactivewindow", "getmouselocation", "--shell"], check=False)
        print(command("xwininfo", "-root", "-tree"), file=sys.stderr)
    if not failed and process.poll() is not None:
        watcher.set()
        config.cleanup()
        raise AssertionError(f"Desktop player exited before Alt+F4 (code {process.returncode})")
    if process.poll() is None:
        if not failed:
            command("xdotool", "windowactivate", "--sync", window)
        subprocess.run(["xdotool", "key", "alt+F4"], check=False)
        try:
            exit_code = process.wait(timeout=5)
        except subprocess.TimeoutExpired as timeout:
            # Keep the original close failure even if emergency cleanup succeeds.
            try:
                status = (Path("/proc") / str(process.pid) / "status").read_bytes()
                print("Desktop core dump in progress:", bool(re.search(rb"^CoreDumping:\s+1$", status, re.M)), flush=True)
            except OSError:
                pass
            subprocess.run(["ps", "-L", "-p", str(process.pid), "-o", "pid,tid,stat,wchan:36,comm"], check=False)
            subprocess.run(["xwininfo", "-root", "-tree"], check=False)
            process.terminate()
            try:
                exit_code = process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                exit_code = process.wait(timeout=5)
            if not failed:
                raise AssertionError(f"Desktop player did not exit cleanly after Alt+F4 (code {exit_code})") from timeout
        if not failed and exit_code != 0:
            raise AssertionError(f"Desktop player exited with non-zero status {exit_code}")
    watcher.set()
    config.cleanup()
