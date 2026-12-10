"""Bounded reader for the static subset of the TFLite FlatBuffer schema used by the GPU host."""
import struct


class Unsupported(ValueError):
    pass


def require(condition, reason):
    if not condition:
        raise Unsupported(reason)


class Table:
    def __init__(self, data, pos):
        self.data = data
        self.pos = pos
        self.vtable = pos - self.read("i", pos)
        self.size = self.read("H", self.vtable)

    def read(self, fmt, pos):
        require(pos >= 0 and pos + struct.calcsize("<" + fmt) <= len(self.data), "invalid offset")
        return struct.unpack_from("<" + fmt, self.data, pos)[0]

    def field(self, index):
        slot = 4 + 2 * index
        offset = self.read("H", self.vtable + slot) if slot < self.size else 0
        return self.pos + offset if offset else None

    def scalar(self, index, fmt="i", default=0):
        pos = self.field(index)
        return self.read(fmt, pos) if pos is not None else default

    def target(self, pos):
        return pos + self.read("I", pos)

    def table(self, index):
        pos = self.field(index)
        return Table(self.data, self.target(pos)) if pos is not None else None

    def vector(self, index, width, limit):
        field = self.field(index)
        if field is None:
            return 0, 0
        pos = self.target(field)
        length = self.read("I", pos)
        require(length <= limit and pos + 4 + width * length <= len(self.data), "invalid vector")
        return pos + 4, length

    def tables(self, index, limit):
        pos, count = self.vector(index, 4, limit)
        return [Table(self.data, self.target(pos + i * 4)) for i in range(count)]

    def ints(self, index):
        pos, count = self.vector(index, 4, 16)
        return struct.unpack_from(f"<{count}i", self.data, pos)

    def bytes(self, index):
        pos, count = self.vector(index, 1, len(self.data))
        return memoryview(self.data)[pos:pos + count]


class Graph:
    def __init__(self, data):
        require(len(data) >= 8 and data[4:8] == b"TFL3", "invalid model")
        model = Table(data, struct.unpack_from("<I", data)[0])
        require(model.scalar(0) == 3, "unsupported model version")
        graphs = model.tables(2, 1)
        require(len(graphs) == 1, "expected one subgraph")
        graph = graphs[0]
        self.input, = graph.ints(1)
        self.output, = graph.ints(2)
        self.tensors = graph.tables(0, 1024)
        self.buffers = model.tables(4, 1024)
        codes = model.tables(1, 128)
        self.ops = []
        for op in graph.tables(3, 512):
            code = codes[op.scalar(0, "I")]
            builtin = max(code.scalar(0, "b"), code.scalar(3))
            require(code.scalar(2, default=1) in ((1, 2) if builtin == 6 else (1,)), "operator version")
            inputs = op.ints(1)
            output, = op.ints(2)
            require(all(0 <= i < len(self.tensors) for i in (*inputs, output)), "invalid tensor index")
            self.ops.append((builtin, bytes(code.bytes(1)), inputs, output, op))
        require(all(0 <= i < len(self.tensors) for i in (self.input, self.output)), "invalid graph I/O")

    def shape(self, index):
        return self.tensors[index].ints(0)

    def constant(self, index):
        return self.buffers[self.tensors[index].scalar(2, "I")].bytes(0)
