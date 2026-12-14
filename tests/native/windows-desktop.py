"""Verify the WebView2 controls and the native D3D11 surface on a Windows desktop."""
import ctypes
import json
import subprocess
import sys
import time
from ctypes import wintypes as w
from pathlib import Path

user = ctypes.WinDLL("user32", use_last_error=True)
gdi = ctypes.WinDLL("gdi32", use_last_error=True)


def api(lib, name, result, *arguments):
    func = getattr(lib, name)
    func.restype, func.argtypes = result, arguments
    return func


find = api(user, "FindWindowW", w.HWND, w.LPCWSTR, w.LPCWSTR)
rect = api(user, "GetClientRect", w.BOOL, w.HWND, ctypes.POINTER(w.RECT))
to_screen = api(user, "ClientToScreen", w.BOOL, w.HWND, ctypes.POINTER(w.POINT))
position = api(user, "SetWindowPos", w.BOOL, w.HWND, w.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, w.UINT)
activate = api(user, "SetForegroundWindow", w.BOOL, w.HWND)
cursor = api(user, "SetCursorPos", w.BOOL, ctypes.c_int, ctypes.c_int)
mouse = api(user, "mouse_event", None, w.DWORD, w.DWORD, w.DWORD, w.DWORD, ctypes.c_size_t)
key = api(user, "keybd_event", None, w.BYTE, w.BYTE, w.DWORD, ctypes.c_size_t)
post = api(user, "PostMessageW", w.BOOL, w.HWND, w.UINT, w.WPARAM, w.LPARAM)
dc = api(user, "GetDC", w.HDC, w.HWND)
release = api(user, "ReleaseDC", ctypes.c_int, w.HWND, w.HDC)
get_pixel = api(gdi, "GetPixel", w.DWORD, w.HDC, ctypes.c_int, ctypes.c_int)
user.SetProcessDPIAware()


def wait(description, read):
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"Player exited with {process.returncode} during {description}")
        value = read()
        if value:
            return value
        time.sleep(0.1)
    raise RuntimeError(f"{description} timed out")


def geometry():
    origin, area = w.POINT(), w.RECT()
    if not (rect(window, ctypes.byref(area)) and to_screen(window, ctypes.byref(origin))):
        raise ctypes.WinError(ctypes.get_last_error())
    return origin.x, origin.y, area.right, area.bottom


def pixel():
    x, y, width, height = geometry()
    handle = dc(None)
    try:
        value = get_pixel(handle, x + width // 4, y + height // 2)
        return [value & 255, (value >> 8) & 255, (value >> 16) & 255]
    finally:
        release(None, handle)


def color(magenta=False):
    red, green, blue = rgb = pixel()
    if magenta:
        return rgb if min(red, blue) > 160 and green < 65 else None
    return rgb if green > 170 and max(red, blue) < 65 else None


def click(fraction=None, *, left=None, right=None, offset=36):
    x, y, width, height = geometry()
    cx = left if left is not None else width - right if right else round(width * fraction)
    assert cursor(x + cx, y + height - offset)
    time.sleep(0.15)
    mouse(2, 0, 0, 0, 0)
    mouse(4, 0, 0, 0, 0)


fixture = Path(sys.argv[2]).resolve()
process = subprocess.Popen([sys.argv[1], "--software-gpu", str(fixture)])
window = None
try:
    window = wait("React title update", lambda: find(None, fixture.name + " | MediaManager"))
    activate(window)
    green = wait("Green video through WebView2", color)
    click(left=80)
    wait("Pause via WebView2", lambda: find(None, fixture.name + " (Paused) | MediaManager") == window)
    assert position(window, None, 45, 50, 660, 425, 0x0004)
    resized = wait("Resized video", lambda: geometry()[2:] if 600 <= geometry()[2] <= 660 and color() else None)
    click(fraction=0.68, offset=80)
    magenta = wait("Paused frame after seeking", lambda: color(True))
    click(right=36)
    wait("Fullscreen video", lambda: geometry()[2] == user.GetSystemMetrics(0) and color(True))
    key(0x1B, 0, 0, 0)
    key(0x1B, 0, 2, 0)
    wait("Restored window", lambda: geometry()[2:] == resized)
    click(left=34, offset=geometry()[3] - 34)
    wait("Stopped playback", lambda: find(None, "MediaManager") == window)
    print(json.dumps({"green": green, "afterSeek": magenta, "resized": resized, "fullscreen": True, "stopped": True}))
finally:
    failed = sys.exc_info()[0] is not None
    if failed and window:
        print(f"Client bounds {geometry()}, desktop center {pixel()}", file=sys.stderr)
    if window:
        post(window, 0x0010, 0, 0)
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
        if not failed:
            raise RuntimeError("The desktop player did not exit after closing its window")
    if not failed:
        assert process.returncode == 0 and not find(None, "MediaManager video")
