"""Build a movie with independently identifiable audio and subtitle tracks."""

import argparse
import subprocess
import tempfile
from pathlib import Path


def build(ffmpeg, output, video=None):
    duration = 60 if video else 20
    picture = ["-i", video] if video else ["-f", "lavfi", "-i", f"color=lime:s=320x180:r=12:d={duration}"]
    with tempfile.TemporaryDirectory() as work:
        chapters = Path(work) / "chapters.ffmeta"
        chapters.write_text(
            f";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1\nSTART=0\nEND={duration // 2}\ntitle=Opening\n"
            f"[CHAPTER]\nTIMEBASE=1/1\nSTART={duration // 2}\nEND={duration}\ntitle=Finale\n",
            encoding="utf-8",
        )
        captions = []
        for name, x, color in [("Left", 16, "0000FF"), ("Right", 216, "FF0000")]:
            path = Path(work) / f"{name}.ass"
            rectangles = [(0, duration, x, 16, color)]
            if name == "Right":
                rectangles.insert(0, (0, 3, x, 64, color))
                rectangles.append((6, duration, 136, 112, "FF00FF"))
            events = "".join(
                f"Dialogue: 0,0:00:{start:02}.00,0:{end // 60:02}:{end % 60:02}.00,Default,,0,0,0,,"
                f"{{\\an7\\pos({left},{top})\\bord0\\shad0\\1c&H{ink}&\\p1}}m 0 0 l 48 0 48 32 0 32\n"
                for start, end, left, top, ink in rectangles
            )
            path.write_text(
                "[Script Info]\nScriptType: v4.00+\nPlayResX: 320\nPlayResY: 180\n"
                "[V4+ Styles]\n"
                "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
                "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, "
                "Alignment, MarginL, MarginR, MarginV, Encoding\n"
                "Style: Default,sans-serif,20,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,"
                "0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1\n"
                "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
                + events,
                encoding="utf-8",
            )
            captions.extend(["-i", str(path)])
        subprocess.run([
            ffmpeg, "-y", "-loglevel", "error", *picture,
            "-f", "lavfi", "-i", f"sine=frequency=440:sample_rate=48000:duration={duration}",
            "-f", "lavfi", "-i", f"sine=frequency=880:sample_rate=48000:duration={duration}", *captions,
            "-f", "ffmetadata", "-i", str(chapters),
            "-map", "0:v", "-map", "1:a", "-map", "2:a", "-map", "3:s", "-map", "4:s", "-map_chapters", "5",
            "-c:v", "copy" if video else "ffv1", "-threads", "1", "-c:a", "flac", "-c:s", "ass", "-max_interleave_delta", "0",
            "-metadata:s:a:0", "title=Main", "-metadata:s:a:0", "language=eng",
            "-metadata:s:a:1", "title=Commentary", "-metadata:s:a:1", "language=fra",
            "-metadata:s:s:0", "title=Left", "-metadata:s:s:0", "language=eng",
            "-metadata:s:s:1", "title=Right", "-metadata:s:s:1", "language=fra",
            "-disposition:a:0", "default", "-disposition:a:1", "0",
            "-disposition:s:0", "0", "-disposition:s:1", "0", str(output),
        ], check=True)


def font_movie(ffmpeg, output):
    """Two active ASS decoders with the same missing font, as after a remux."""
    with tempfile.TemporaryDirectory() as work:
        inputs = []
        for i, (x, y) in enumerate([(64, 45), (256, 135)]):
            path = Path(work) / f"caption-{i}.ass"
            path.write_text(
                "[Script Info]\nScriptType: v4.00+\nPlayResX: 320\nPlayResY: 180\n"
                "[V4+ Styles]\n"
                "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
                "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, "
                "Alignment, MarginL, MarginR, MarginV, Encoding\n"
                "Style: Default,Caption Fixture,55,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,"
                "0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1\n"
                "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n"
                f"Dialogue: 0,0:00:00.00,0:00:08.00,Default,,0,0,0,,{{\\pos({x},{y})}}A\n",
                encoding="utf-8",
            )
            inputs.extend(["-i", str(path)])
        subprocess.run([ffmpeg, "-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=black:s=320x180:r=12:d=8",
                        *inputs, "-map", "0:v", "-map", "1:s", "-map", "2:s", "-c:v", "ffv1", "-threads", "1",
                        "-c:s", "ass", output], check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ffmpeg")
    parser.add_argument("output")
    parser.add_argument("video", nargs="?")
    parser.add_argument("--without-cues", metavar="OUTPUT")
    parser.add_argument("--font-movie", metavar="OUTPUT")
    args = parser.parse_args()
    build(args.ffmpeg, args.output, args.video)
    if args.font_movie:
        font_movie(args.ffmpeg, args.font_movie)
    if args.without_cues:
        # A different default also exercises explicit track IDs across a layout change.
        subprocess.run([args.ffmpeg, "-y", "-loglevel", "error", "-i", args.output, "-map", "0", "-c", "copy",
                        "-disposition:s:0", "default", "-max_interleave_delta", "0", "-live", "1",
                        args.without_cues], check=True)
