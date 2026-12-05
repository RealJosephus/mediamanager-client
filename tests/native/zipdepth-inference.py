import argparse
import hashlib
import json
import subprocess
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort


parser = argparse.ArgumentParser()
parser.add_argument("models", type=Path)
parser.add_argument("clip", type=Path)
parser.add_argument("--vulkan", action="store_true")
args = parser.parse_args()
manifest = json.loads(Path("packages/plugins/zipdepth/model.json").read_text())
models = args.models / manifest["id"]
clip = args.clip
assert hashlib.sha256(clip.read_bytes()).hexdigest() == "8e6942c65e9e1fc4c21c75ba352f2d0cc12eb45e52c888429fda1c913d79ee0f"
frames = subprocess.check_output([
    "ffmpeg", "-v", "error", "-i", str(clip), "-vf",
    "select='eq(n,45)+eq(n,46)+eq(n,300)',scale=512:288:flags=area,format=rgb24",
    "-fps_mode", "passthrough", "-frames:v", "3", "-f", "rawvideo", "pipe:1",
])
frames = np.frombuffer(frames, dtype=np.uint8).reshape(3, 288, 512, 3).astype(np.float32) / 255
onnx = manifest["artifacts"]["onnx"]
options = ort.SessionOptions()
options.intra_op_num_threads = 2
desktop = ort.InferenceSession(str(models / onnx["file"]), options, providers=["CPUExecutionProvider"])
src, = desktop.get_inputs()
dst, = desktop.get_outputs()
assert (src.name, src.shape, dst.name, dst.shape) == (onnx["inputName"], onnx["inputShape"], onnx["outputName"], onnx["outputShape"])
assert src.type == dst.type == "tensor(float)"

references = [desktop.run([dst.name], {src.name: np.ascontiguousarray(frame.transpose(2, 0, 1)[None])})[0][0, 0]
              for frame in frames]


def compare(name, infer, mean_limit, max_limit):
    outputs = []
    for index in (0, 1, 2, 0):
        start = time.perf_counter()
        depth = infer(frames[index])
        elapsed = (time.perf_counter() - start) * 1000
        reference = references[index]
        assert depth.shape == reference.shape == (288, 512)
        assert np.isfinite(depth).all() and np.isfinite(reference).all() and min(depth.min(), reference.min()) >= 0
        span = float(np.ptp(reference))
        assert span > 0.001
        errors = abs(depth - reference) / span
        correlation = float(np.corrcoef(depth.ravel(), reference.ravel())[0, 1])
        receipt = {"backend": name, "frame": [45, 46, 300][index], "ms": elapsed, "range": span,
                   "correlation": correlation, "normalizedMeanError": float(errors.mean()), "normalizedMaxError": float(errors.max())}
        print(json.dumps(receipt), flush=True)
        assert correlation > 0.999 and errors.mean() < mean_limit and errors.max() < max_limit, receipt
        outputs.append(depth)
    assert np.array_equal(outputs[0], outputs[3]), "The repeated frame retained state from the other scene"
    assert all(not np.array_equal(outputs[0], value) for value in outputs[1:3])


def test_tflite():
    from ai_edge_litert.interpreter import Interpreter

    asset = manifest["artifacts"]["tflite"]
    mobile = Interpreter(model_path=str(models / asset["file"]), num_threads=2)
    mobile.allocate_tensors()
    image, = mobile.get_input_details()
    packed, = mobile.get_output_details()
    assert list(image["shape"]) == asset["inputShape"] and list(packed["shape"]) == asset["outputShape"]
    assert image["dtype"] == packed["dtype"] == np.float32

    def infer(frame):
        mobile.set_tensor(image["index"], frame[None])
        mobile.invoke()
        tiles = mobile.get_tensor(packed["index"])[0]
        height, width, _ = tiles.shape
        return tiles.reshape(height, width, 2, 2).transpose(0, 2, 1, 3).reshape(2 * height, 2 * width).clip(min=0)

    compare("LiteRT CPU", infer, 0.005, 0.05)


def test_vulkan(ncnn, device):
    asset = manifest["ncnn"]
    with ncnn.Net() as net:
        net.set_vulkan_device(device)
        net.opt.use_vulkan_compute = True
        net.opt.use_fp16_storage = True
        net.opt.use_fp16_arithmetic = False
        assert net.load_param(str(models / asset["graph"]["file"])) == 0
        assert net.load_model(str(models / asset["weights"]["file"])) == 0
        assert net.input_names() == [asset["inputName"]] and net.output_names() == [asset["outputName"]]
        assert net.opt.use_vulkan_compute and all(layer.support_vulkan for layer in net.layers())
        name = ncnn.get_gpu_info(device).device_name()

        def infer(frame):
            with net.create_extractor() as extractor:
                rgb = np.ascontiguousarray(frame.transpose(2, 0, 1))
                assert extractor.input(asset["inputName"], ncnn.Mat(rgb)) == 0
                result, output = extractor.extract(asset["outputName"])
                assert result == 0 and output.c == 1
                return np.asarray(output).copy()[0]

        compare(name, infer, 0.01, 0.03)


if args.vulkan:
    import ncnn

    try:
        count = ncnn.get_gpu_count()
        assert count > 0, "A Vulkan compute device is required"
        for device in range(count):
            test_vulkan(ncnn, device)
    finally:
        ncnn.destroy_gpu_instance()
else:
    test_tflite()
