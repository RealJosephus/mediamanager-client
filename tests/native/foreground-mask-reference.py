"""Regenerate the native playback goldens. Requires mediapipe==0.10.35, numpy and Pillow.

Generate portrait.mkv with foreground-mask-movie.sh, then pass the ffmpeg binary and movie
to this script. Each pose is decoded and segmented independently.
"""
import subprocess
import sys
from pathlib import Path

import mediapipe as mp
import numpy as np
from mediapipe.tasks.python import BaseOptions, vision
from PIL import Image

fixtures = Path(__file__).resolve().parent
model = fixtures.parents[1] / "packages/plugins/mask-mediapipe-selfie/selfie_segmenter_landscape.tflite"
options = vision.ImageSegmenterOptions(
    base_options=BaseOptions(model_asset_path=str(model), delegate=BaseOptions.Delegate.CPU),
    output_confidence_masks=True,
)
with vision.ImageSegmenter.create_from_options(options) as segmenter:
    for seconds in (1, 3):
        rgb = subprocess.check_output([
            sys.argv[1], "-loglevel", "error", "-ss", str(seconds), "-i", sys.argv[2],
            "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
        ])
        image = np.frombuffer(rgb, np.uint8).reshape((144, 256, 3))
        result = segmenter.segment(mp.Image(image_format=mp.ImageFormat.SRGB, data=image))
        confidence = result.confidence_masks[0].numpy_view().squeeze()
        Image.fromarray(np.rint(confidence * 255).astype(np.uint8)).save(fixtures / f"foreground-mask-{seconds}s.png")
