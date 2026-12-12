import argparse
import hashlib
import json
import subprocess
import time
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import onnxruntime as ort


parser = argparse.ArgumentParser()
parser.add_argument("models", type=Path)
parser.add_argument("clip", type=Path)
backend = parser.add_mutually_exclusive_group()
backend.add_argument("--vulkan", action="store_true")
backend.add_argument("--buffer-runner", type=Path)
backend.add_argument("--android-buffers", action="store_true")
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


sequence = (0, 1, 2, 0)


def compare(name, samples, mean_limit, max_limit, reference_maps=references):
    outputs = []
    for index, (depth, elapsed) in zip(sequence, samples, strict=True):
        reference = reference_maps[index]
        assert depth.shape == reference.shape == (288, 512)
        assert np.isfinite(depth).all() and np.isfinite(reference).all() and min(depth.min(), reference.min()) >= 0
        span = float(np.ptp(reference))
        assert span > 0.001
        errors = abs(depth - reference) / span
        correlation = float(np.corrcoef(depth.ravel(), reference.ravel())[0, 1])
        receipt = {"backend": name, "frame": [45, 46, 300][index], "range": span,
                   "correlation": correlation, "normalizedMeanError": float(errors.mean()), "normalizedMaxError": float(errors.max())}
        if elapsed is not None:
            receipt["ms"] = elapsed
        print(json.dumps(receipt), flush=True)
        assert correlation > 0.999 and errors.mean() < mean_limit and errors.max() < max_limit, receipt
        outputs.append(depth)
    assert np.array_equal(outputs[0], outputs[3]), "The repeated frame retained state from the other scene"
    assert all(not np.array_equal(outputs[0], value) for value in outputs[1:3])


def timed_frames(infer):
    for index in sequence:
        start = time.perf_counter()
        depth = infer(frames[index])
        yield depth, (time.perf_counter() - start) * 1000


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

    compare("LiteRT CPU", timed_frames(infer), 0.005, 0.05)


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

        compare(name, timed_frames(infer), 0.01, 0.03)


def test_buffers(name, run):
    asset = manifest["ncnn"]
    with TemporaryDirectory() as work:
        rgb, depth = (Path(work) / filename for filename in ("rgb.f32", "depth.f32"))
        np.ascontiguousarray(frames[list(sequence)].transpose(0, 3, 1, 2), dtype="<f4").tofile(rgb)
        run(models / asset["graph"]["file"], models / asset["weights"]["file"], asset["inputName"], asset["outputName"], rgb, depth)
        maps = np.fromfile(depth, dtype="<f4").reshape(len(sequence), 288, 512)
        compare(name, ((value, None) for value in maps), 0.01, 0.03)


def android_buffers(graph, weights, src_name, dst_name, rgb, depth):
    work = "/data/local/tmp/zipdepth"
    subprocess.run(["adb", "push", graph, weights, rgb, work + "/"], check=True)
    subprocess.run(["adb", "shell", f"LD_LIBRARY_PATH={work}", f"{work}/zipdepth-buffers", "0",
                    f"{work}/{graph.name}", f"{work}/{weights.name}", src_name, dst_name,
                    f"{work}/{rgb.name}", f"{work}/{depth.name}"], check=True)
    subprocess.run(["adb", "pull", f"{work}/{depth.name}", depth], check=True)


def test_android_decoder():
    asset = manifest["ncnn"]
    remote = "/data/local/tmp/zipdepth"
    with TemporaryDirectory() as work:
        movie = Path(work) / "sequence.mp4"
        # All-intra AVC at fixed QP makes the repeated scene an independently decoded, identical image.
        source = np.rint(frames[list(sequence)] * 255).astype(np.uint8)
        subprocess.run(["ffmpeg", "-v", "error", "-f", "rawvideo", "-pixel_format", "rgb24", "-video_size", "512x288",
                        "-framerate", "2", "-i", "pipe:0", "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
                        "-c:v", "libx264", "-threads", "1", "-profile:v", "baseline", "-qp", "12", "-g", "1", "-bf", "0",
                        "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
                        "-map_metadata", "-1", str(movie)], input=source.tobytes(), check=True)
        def decode_rgb(matrix, color_range):
            raw = subprocess.check_output(["ffmpeg", "-v", "error", "-i", str(movie), "-vf",
                                           f"scale=in_color_matrix={matrix}:in_range={color_range}:out_range=pc,format=rgb24",
                                           "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"])
            return np.frombuffer(raw, dtype=np.uint8).reshape(4, 288, 512, 3).transpose(0, 3, 1, 2) / 255

        decoded = decode_rgb("bt709", "tv")
        assert np.array_equal(decoded[0], decoded[3])
        subprocess.run(["adb", "push", movie, remote + "/"], check=True)
        shaders = Path("packages/plugins/zipdepth")
        subprocess.run(["adb", "push", shaders / "rgb.comp", remote + "/"], check=True)
        subprocess.run(["adb", "shell", f"LD_LIBRARY_PATH={remote}", f"{remote}/zipdepth-buffers", "0",
                        f"{remote}/{asset['graph']['file']}", f"{remote}/{asset['weights']['file']}",
                        asset["inputName"], asset["outputName"], f"{remote}/{movie.name}",
                        f"{remote}/movie-depth.f32", f"{remote}/movie-rgb.f32", f"{remote}/rgb.comp"], check=True, timeout=360)
        for name in ("movie-depth.f32", "movie-rgb.f32"):
            subprocess.run(["adb", "pull", f"{remote}/{name}", str(Path(work) / name)], check=True)
        sampled, replay_rgb = np.fromfile(Path(work) / "movie-rgb.f32", dtype="<f4").reshape(2, 4, 3, 288, 512)
        depths, replay_depths = np.fromfile(Path(work) / "movie-depth.f32", dtype="<f4").reshape(2, 4, 288, 512)
        for stage, first, second in (("RGB", sampled, replay_rgb), ("depth", depths, replay_depths)):
            delta = np.abs(second - first).reshape(4, -1)
            print(json.dumps({"decoderReopen": stage, "changed": np.count_nonzero(delta, axis=1).tolist(),
                              "maxError": delta.max(axis=1).tolist(), "meanError": delta.mean(axis=1).tolist()}), flush=True)
        assert np.isfinite(sampled).all() and sampled.min() >= 0 and sampled.max() <= 1
        assert np.array_equal(sampled[0], sampled[3]), "The decoded RGB changed after a scene cut"
        rgb_passed = True
        for index, (rgb, expected) in enumerate(zip(sampled, decoded, strict=True)):
            errors = np.abs(rgb - expected)
            mean, p95 = float(errors.mean()), float(np.quantile(errors, 0.95))
            print(json.dumps({"frame": index, "decoderRgbMeanError": mean, "decoderRgbP95": p95}), flush=True)
            rgb_passed = rgb_passed and mean < 0.014 and p95 < 0.045
        if not rgb_passed:
            for matrix, color_range in (("bt601", "pc"), ("bt601", "tv"), ("bt709", "pc")):
                errors = abs(sampled - decode_rgb(matrix, color_range))
                print(json.dumps({"matrix": matrix, "range": color_range, "meanErrorByChannel": errors.mean(axis=(0, 2, 3)).tolist()}), flush=True)
        expected = [desktop.run([dst.name], {src.name: rgb[None]})[0][0, 0] for rgb in sampled[:3]]
        compare("Android decoder to Vulkan depth", ((value, None) for value in depths), 0.01, 0.03, expected)
        assert rgb_passed, "The Vulkan RGB tensor differs from the tagged BT.709 limited-range video"
        subprocess.run(["adb", "push", shaders / "scene.frag", shaders / "normalize.frag", shaders / "dibr.frag", remote + "/"], check=True)
        result = subprocess.run(["adb", "shell", f"LD_LIBRARY_PATH={remote}", f"{remote}/zipdepth-buffers", "0",
                                 f"{remote}/{asset['graph']['file']}", f"{remote}/{asset['weights']['file']}",
                                 asset["inputName"], asset["outputName"], f"{remote}/{movie.name}",
                                 f"{remote}/scene.frag", f"{remote}/normalize.frag", f"{remote}/dibr.frag", f"{remote}/eyes.rgba",
                                 f"{remote}/rgb.comp"], timeout=360, stdout=subprocess.PIPE, text=True)
        print(result.stdout, flush=True)
        result.check_returncode()
        reports = [json.loads(line.removeprefix("Stereo frame ")) for line in result.stdout.splitlines() if line.startswith("Stereo frame ")]
        assert len(reports) == len(sequence)
        for i, report in enumerate(reports):
            assert report["captured"] == report["submitted"] == report["completed"] == i + 1
            assert report["picturePtsUs"] == report["depthPtsUs"] == i * 500000 and report["depthActive"]
            assert report["pictureQueuedNs"] > 0 and report["totalInferenceMs"] > 0 and report["eyePairs"] > report["monoPairs"]
        assert reports[-1]["cuts"] == 2 and reports[-1]["discontinuities"] == 0
        restored, = [json.loads(line.removeprefix("Restored stereo ")) for line in result.stdout.splitlines() if line.startswith("Restored stereo ")]
        assert restored["eyePairs"] == reports[-1]["eyePairs"] + 2 and restored["monoPairs"] == reports[-1]["monoPairs"] + 1
        assert restored["submitted"] == len(sequence) and restored["depthPtsUs"] == reports[-1]["depthPtsUs"]
        replay, = [json.loads(line.removeprefix("Rewound stereo ")) for line in result.stdout.splitlines() if line.startswith("Rewound stereo ")]
        eyes_file = Path(work) / "eyes.rgba"
        subprocess.run(["adb", "pull", f"{remote}/eyes.rgba", eyes_file], check=True)
        replay_file = Path(work) / "rewound.rgba"
        subprocess.run(["adb", "pull", f"{remote}/eyes.rgba.replay", replay_file], check=True)
        rgba = np.fromfile(eyes_file, dtype=np.uint8).reshape(4, 288, 2, 512, 4)
        rewound = np.fromfile(replay_file, dtype=np.uint8).reshape(rgba.shape[1:])
        for action, observation in (("after cut", rgba[-1]), ("after rewind", rewound)):
            delta = np.abs(rgba[0].astype(np.int16) - observation)
            print(json.dumps({"repeat": action, "maxError": int(delta.max()), "meanError": float(delta.mean()),
                              "samplesChangedRGBA": np.count_nonzero(delta, axis=(0, 1, 2)).tolist()}), flush=True)
        eyes = rgba[..., :3].astype(np.float32) / 255
        reference = decoded.transpose(0, 2, 3, 1)
        for i in range(len(sequence)):
            left, right = eyes[i, :, 0], eyes[i, :, 1]
            difference = float(np.mean(np.abs(left - right)))
            observed = np.array([reports[i]["inverseDepthLow"], reports[i]["inverseDepthHigh"]])
            # texelFetch uses the integer centers of the 16 x 9 cells of packed half pairs.
            grid = depths[i, 16::32].reshape(9, 256, 2)[:, 8::16].ravel()
            bounds = np.sort(grid)[[len(grid) // 50, -1 - len(grid) // 50]]
            if i == 1:  # The second picture shares a shot with the first.
                bounds = first_bounds + 0.25 * (bounds - first_bounds)
            if i == 0:
                first_bounds = bounds
            print(json.dumps({"ptsUs": reports[i]["depthPtsUs"], "meanStereoDifference": difference,
                              "vulkanDepthBounds": bounds.tolist(), "glesDepthBounds": observed.tolist(),
                              "meanRgbError": [float(np.mean(np.abs(eye - reference[i]))) for eye in (left, right)]}), flush=True)
            assert np.array_equal(observed, bounds), "GLES sampled the wrong Vulkan depth map"
            assert difference > 0.001, "The two rendered eyes are identical"
            for eye in (left, right):
                assert np.mean(np.abs(eye - reference[i])) < 0.09, "Wrong color frame or orientation in a depth view"
        assert np.array_equal(rgba[0], rgba[-1]), "A repeated picture retained disparity or normalization from the preceding shot"
        assert replay["captured"] == 2 * len(sequence) and replay["discontinuities"] == 1 and replay["cuts"] == 4
        assert replay["depthPtsUs"] == replay["picturePtsUs"] == reports[-1]["picturePtsUs"]
        assert replay["completed"] == replay["submitted"] and replay["lateResults"] > restored["lateResults"]
        assert np.array_equal(rgba[0], rewound), "An old inference leaked into the repeated picture after rewind"
        assert np.array_equal(sampled, replay_rgb), "Reopening MediaCodec changed the input tensor"
        assert np.array_equal(depths, replay_depths), "The Vulkan model changed depth across identical decoder inputs"
        print("Observed four PTS-matched full-resolution stereo pairs from the production renderer", flush=True)


if args.android_buffers:
    test_buffers("Android Vulkan buffers", android_buffers)
    test_android_decoder()
elif args.vulkan or args.buffer_runner:
    import ncnn

    try:
        count = ncnn.get_gpu_count()
        assert count > 0, "A Vulkan compute device is required"
        for device in range(count):
            if args.buffer_runner:
                def run(*paths):
                    subprocess.run([args.buffer_runner.resolve(), str(device), *paths], check=True)
                test_buffers(ncnn.get_gpu_info(device).device_name() + " Vulkan buffers", run)
            else:
                test_vulkan(ncnn, device)
    finally:
        ncnn.destroy_gpu_instance()
else:
    test_tflite()
