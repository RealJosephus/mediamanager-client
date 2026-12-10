"""Regenerate the CPU reference with mediapipe==0.10.35, numpy and Pillow."""
from pathlib import Path

import mediapipe as mp
import numpy as np
from PIL import Image
from mediapipe.tasks.python import BaseOptions, vision

fixtures = Path(__file__).parent / "fixtures"
model = fixtures.parents[2] / "packages/plugins/mask-mediapipe-selfie/selfie_segmenter_landscape.tflite"
frame = np.array(Image.open(fixtures / "mask-portrait.png").convert("RGB"))
options = vision.ImageSegmenterOptions(
    base_options=BaseOptions(model_asset_path=str(model), delegate=BaseOptions.Delegate.CPU),
    output_confidence_masks=True,
)
with vision.ImageSegmenter.create_from_options(options) as segmenter:
    result = segmenter.segment(mp.Image(image_format=mp.ImageFormat.SRGB, data=frame))
    confidence = np.squeeze(result.confidence_masks[0].numpy_view())
    Image.fromarray(np.rint(confidence * 255).astype(np.uint8)).save(fixtures / "mask-confidence.png")
