"""Observe controls painted by the actual GTK WebView over native video."""
import time
from pathlib import Path


def has_pause_bars(image, x, bottom):
    # Look for both white bars of the 27px glyph in the second button.
    area = image.crop((x + 60, bottom - 54, x + 104, bottom - 10)).convert("RGB")
    columns = [i for i in range(area.width)
               if sum(min(area.getpixel((i, j))) > 180 for j in range(area.height)) >= 8]
    return any(3 <= columns[i] - columns[i - 1] <= 12 for i in range(2, len(columns) - 1))


def wait_for_pause(wait, capture, move, filename):
    # mpv and the window title may both be ready before React has a clock.
    # Wake the overlay with motion only. The caller sends exactly one click.
    move(0)
    next_move = time.monotonic() + 0.6
    delta = 3

    def visible():
        nonlocal next_move, delta
        image, x, bottom = capture()
        with image:
            if has_pause_bars(image, x, bottom):
                directory = Path(".test-output")
                directory.mkdir(exist_ok=True)
                image.save(directory / filename)
                return True
        if time.monotonic() >= next_move:
            move(delta)
            delta = -delta
            next_move = time.monotonic() + 0.6
        return False

    wait("The WebView did not paint the pause button above mpv", visible)
