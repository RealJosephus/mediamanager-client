"""Lower supported TFLite operations to libplacebo fragment passes at native packaging time.

Only tensor shapes, numeric constants and checked operator options enter the generated graph.
Feature maps are NHWC, tiled horizontally in groups of four channels per texture.
"""
import math
import struct
from collections import Counter

from tflite import Graph, require


def groups(channels):
    return (channels + 3) // 4


def feature(graph, index):
    batch, height, width, channels = graph.shape(index)
    require(batch == 1 and 0 < channels <= 256 and 0 < height <= 512 and 0 < width <= 512
            and width * groups(channels) <= 4096 and graph.tensors[index].scalar(1, "b") == 0,
            "unsupported feature map")
    return height, width, channels


ACTIVATIONS = {
    19: "max(value, vec4(0.0))",
    117: "value * clamp(value + 3.0, 0.0, 6.0) / 6.0",
    14: "1.0 / (1.0 + exp(-value))",
}


class Compiler:
    def __init__(self, graph):
        self.graph = graph
        self.names = {graph.input: "HOOKED"}
        self.constants = {}
        self.parts = []
        self.texels = 0
        self.weight_bytes = 0

    def constant(self, index):
        index = self.constants.get(index, index)
        dtype = self.graph.tensors[index].scalar(1, "b")
        require(dtype in (0, 1), "expected float weights")
        data = self.graph.constant(index)
        count = math.prod(self.graph.shape(index))
        require(0 < count <= 2**20 and len(data) == count * (4 if dtype == 0 else 2), "bad weight shape")
        values = struct.unpack_from(f"<{count}{'f' if dtype == 0 else 'e'}", data)
        require(all(math.isfinite(x) for x in values), "non-finite weight")
        return values

    def emit(self, name, shape, bindings, code, activation=None, final=False):
        h, w, c = shape
        self.texels += h * w * groups(c)
        require(self.texels <= 8 * 1024 * 1024, "graph exceeds the host texture budget")
        lines = ["//!HOOK MAIN", *["//!BIND " + b for b in dict.fromkeys(bindings)]]
        if not final:
            lines.append("//!SAVE " + name)
        lines += [f"//!WIDTH {w * groups(c)}", f"//!HEIGHT {h}", "//!COMPONENTS 4",
                  "vec4 hook() {", "ivec2 pos = ivec2(gl_FragCoord.xy);",
                  f"int group = pos.x / {w}; pos.x %= {w};", code,
                  "return " + ACTIVATIONS.get(activation, "value") + ";", "}"]
        self.parts.append("\n".join(lines))

    def convolution(self, builtin, custom, op, args, output, shape):
        src, weights, bias = args
        ih, iw, ic = feature(self.graph, src)
        oh, ow, oc = shape
        planes, kh, kw, wc = self.graph.shape(weights)
        kernels = self.constant(weights)
        biases = self.constant(bias)
        require(len(biases) == oc and max(kw, kh) <= 7 and min(kw, kh) >= 1, "kernel size")
        depthwise = builtin == 4
        transpose = builtin == 32
        if transpose:
            require(custom == b"Convolution2DTransposeBias" and bytes(op.bytes(5)) == struct.pack("<3i", 1, 2, 2)
                    and (kh, kw, oh, ow) == (2, 2, ih * 2, iw * 2), "unsupported transpose convolution")
            sx = sy = 2
            px = py = 0
        else:
            opts = op.table(4)
            sx, sy = opts.scalar(1), opts.scalar(2)
            dilation = 5 if depthwise else 4
            require(opts.scalar(dilation, default=1) == opts.scalar(dilation + 1, default=1) == 1
                    and opts.scalar(dilation - 1, "b") == 0 and min(sx, sy) > 0, "convolution options")
            padding = opts.scalar(0, "b")
            require(padding in (0, 1), "padding mode")
            def axis(size, kernel, stride):
                n = (size + stride - 1) // stride if padding == 0 else (size - kernel) // stride + 1
                return n, max(0, (n - 1) * stride + kernel - size) // 2 if padding == 0 else 0
            x, px = axis(iw, kw, sx)
            y, py = axis(ih, kh, sy)
            require((y, x) == (oh, ow), "convolution output size")
            if depthwise:
                require(opts.scalar(3) == 1, "depth multiplier")
        require((planes, wc) == ((1, ic) if depthwise else (oc, ic))
                and (not depthwise or oc == ic), "convolution channels")

        name = f"weights{output}"
        ig = groups(ic)
        texels_per_row = 1 + kh * kw * (1 if depthwise else ig * 4)
        self.weight_bytes += texels_per_row * groups(oc) * 16
        require(texels_per_row <= 4096 and self.weight_bytes <= 7 * 1024 * 1024, "graph exceeds the host weight budget")
        table = []
        for g in range(groups(oc)):
            table.extend(biases[g * 4 + lane] if g * 4 + lane < oc else 0 for lane in range(4))
            for k in range(kh * kw):
                if depthwise:
                    table.extend(kernels[k * ic + g * 4 + lane] if g * 4 + lane < oc else 0 for lane in range(4))
                    continue
                for j in range(ig):
                    for lane in range(4):
                        o = 4 * g + lane
                        for c in range(j * 4, j * 4 + 4):
                            table.append(kernels[(o * kh * kw + k) * ic + c] if o < oc and c < ic else 0)
        row = len(table) // (4 * groups(oc))
        require(row <= 4096, "weight texture width")
        packed = struct.pack(f"<{len(table)}f", *table).hex()
        self.parts.append(f"//!TEXTURE {name}\n//!SIZE {row} {groups(oc)}\n//!FORMAT rgba32f\n//!FILTER NEAREST\n{packed}")
        a = self.names[src]
        code = f"vec4 value = texelFetch({name}, ivec2(0, group), 0);\n"
        if transpose:
            code += f"ivec2 q = pos / 2; int k = (pos.y % 2) * 2 + pos.x % 2;\n"
        else:
            code += (f"for (int y = 0; y < {kh}; y++) for (int x = 0; x < {kw}; x++) {{\n"
                     f"ivec2 q = pos * ivec2({sx}, {sy}) + ivec2(x - {px}, y - {py});\n"
                     f"if (q.x < 0 || q.y < 0 || q.x >= {iw} || q.y >= {ih}) continue;\nint k = y * {kw} + x;\n")
        if depthwise:
            code += (f"value += texelFetch({a}_raw, q + ivec2(group * {iw}, 0), 0)"
                     f" * texelFetch({name}, ivec2(1 + k, group), 0);\n")
        else:
            code += (f"for (int j = 0; j < {ig}; j++) {{\n"
                     f"vec4 input4 = texelFetch({a}_raw, q + ivec2(j * {iw}, 0), 0);\n"
                     f"int base = 1 + (k * {ig} + j) * 4;\n")
            for lane, component in enumerate("xyzw"):
                code += f"value.{component} += dot(input4, texelFetch({name}, ivec2(base + {lane}, group), 0));\n"
            code += "}\n"
        return [a, name], code + ("" if transpose else "}")

    def compile(self):
        graph = self.graph
        consumers = Counter(i for _, _, inputs, _, _ in graph.ops for i in inputs)
        consumers[graph.output] += 1
        fused = {inputs[0]: (kind, out) for kind, _, inputs, out, _ in graph.ops
                 if kind in ACTIVATIONS and len(inputs) == 1 and consumers[inputs[0]] == 1}
        for kind, custom, inputs, out, op in graph.ops:
            if kind == 6:  # DEQUANTIZE of constant FP16 weights
                src, = inputs
                require(graph.tensors[src].scalar(1, "b") == 1 and graph.shape(src) == graph.shape(out),
                        "unsupported dequantize")
                self.constants[out] = src
                continue
            h, w, c = shape = feature(graph, out)
            src = inputs[0]
            ih, iw, ic = feature(graph, src)
            a = self.names[src]
            if kind in ACTIVATIONS and out in self.names:
                continue
            bindings = [a]
            fetch = f"texelFetch({a}_raw, pos + ivec2(group * {iw}, 0), 0)"
            if kind in (3, 4, 32):
                bindings, code = self.convolution(kind, custom, op, inputs, out, shape)
            elif kind in ACTIVATIONS:
                require(shape == (ih, iw, ic), "activation shape")
                code = f"vec4 value = {fetch}; value = {ACTIVATIONS[kind]};"
            elif kind in (0, 18):  # ADD, MUL, including spatial broadcast
                _, other = inputs
                bh, bw, bc = feature(graph, other)
                opts = op.table(4)
                require((not opts or opts.scalar(0, "b") == 0) and shape == (ih, iw, ic)
                        and bc == c and bh in (1, h) and bw in (1, w), "broadcast shape")
                b = self.names[other]
                bindings.append(b)
                code = (f"ivec2 q = min(pos, ivec2({bw - 1}, {bh - 1})) + ivec2(group * {bw}, 0);\n"
                        f"vec4 value = {fetch} {'+' if kind == 0 else '*'} texelFetch({b}_raw, q, 0);")
            elif kind == 40:  # Spatial mean reduced on each axis to bound shader loop lengths.
                require(shape == (1, 1, ic) and bytes(graph.constant(inputs[1])) == struct.pack("<2i", 1, 2)
                        and op.table(4).scalar(0, "b") == 1, "mean axes")
                row = f"rows{out}"
                self.emit(row, (ih, 1, c), [a], f"vec4 value = vec4(0); for (int x=0; x<{iw}; x++)"
                          f" value += texelFetch({a}_raw, ivec2(group * {iw} + x, pos.y), 0); value /= {iw}.0;")
                bindings = [row]
                code = (f"vec4 value = vec4(0); for (int y=0; y<{ih}; y++)"
                        f" value += texelFetch({row}_raw, ivec2(group, y), 0); value /= {ih}.0;")
            elif kind == 23:  # RESIZE_BILINEAR with half-pixel centers
                opts = op.table(4)
                require(c == ic and bytes(graph.constant(inputs[1])) == struct.pack("<2i", h, w)
                        and opts.scalar(2, "b") == 0 and opts.scalar(3, "b") == 1, "resize options")
                code = (f"vec2 q = clamp((vec2(pos) + 0.5) * vec2({iw}.0/{w}.0, {ih}.0/{h}.0),"
                        f" vec2(0.5), vec2({iw}.0, {ih}.0) - 0.5);\n"
                        f"vec4 value = textureLod({a}_raw, (q + vec2(group * {iw}, 0)) / {a}_size, 0.0);")
            else:
                raise ValueError(f"unsupported TFLite operator {kind}")
            activation, result = fused.get(out, (None, out))
            require(feature(graph, result) == shape, "fused activation shape")
            name = self.names[out] = self.names[result] = f"tensor{result}"
            self.emit(name, shape, bindings, code, activation)
        a = self.names[graph.output]
        h, w, c = feature(graph, graph.output)
        channel = "0"
        if c > 1:
            self.parts.insert(0, f"//!PARAM fgChannel\n//!TYPE int\n//!MINIMUM 0\n//!MAXIMUM {c-1}\n0")
            channel = "fgChannel"
        self.emit("", (h, w, 1), [a], f"float p = texelFetch({a}_raw, pos + ivec2(({channel}/4)*{w}, 0), 0)[{channel}%4];"
                  " vec4 value = vec4(p,p,p,1);", final=True)
        return "\n\n".join(self.parts) + "\n"


def compile_model(weights, inventory):
    graph = Graph(weights)
    for index, key in [(graph.input, "input"), (graph.output, "output")]:
        h, w, c = feature(graph, index)
        item = inventory[key]
        require(item["layout"] == "NHWC" and item["dtype"] == "float32"
                and item["shape"] == [1, h, w, c] and item["range"] == [0, 1], "model inventory mismatch")
    require(inventory["input"]["color"] == "RGB" and inventory["input"]["shape"][3] == 3, "expected RGB")
    return Compiler(graph).compile()
