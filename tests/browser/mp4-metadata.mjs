import assert from 'node:assert/strict';

const payloads = {
  mdcv: Buffer.from('21349baa199608fc8a4839083d1340420098968000000032', 'hex'),
  clli: Buffer.from('03e80190', 'hex'),
};

function boxes(data, start, end) {
  const found = [];
  for (let offset = start; offset < end;) {
    assert.ok(offset + 8 <= end, 'Incomplete box header');
    const size = data.readUInt32BE(offset);
    assert.ok(size >= 8 && offset + size <= end, 'Invalid box length');
    found.push({ offset, size, type: data.toString('ascii', offset + 4, offset + 8) });
    offset += size;
  }
  return found;
}

function sampleEntryPath(data) {
  const path = [];
  let children = boxes(data, 0, data.length);
  for (const type of ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd', 'vp09']) {
    const box = children.find(child => child.type === type);
    if (!box) return [];
    path.push(box);
    if (type !== 'vp09') {
      children = boxes(data, box.offset + (type === 'stsd' ? 16 : 8), box.offset + box.size);
    }
  }
  return path;
}

export function withHdrBoxes(file) {
  const path = sampleEntryPath(file);
  assert.ok(path.length, 'Expected one VP9 video sample entry in the generated MP4');
  const added = Buffer.concat(Object.entries(payloads).map(([type, payload]) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(8 + payload.length);
    header.write(type, 4);
    return Buffer.concat([header, payload]);
  }));
  const leaf = path.at(-1), at = leaf.offset + leaf.size;
  const input = Buffer.concat([file.subarray(0, at), added, file.subarray(at)]);
  for (const box of path) input.writeUInt32BE(box.size + added.length, box.offset);
  return input;
}

export function verifyHdrBoxes(appendBuffers) {
  for (const bytes of appendBuffers) {
    const buffer = Buffer.from(bytes);
    const entry = sampleEntryPath(buffer).at(-1);
    if (!entry) continue;
    const children = boxes(buffer, entry.offset + 86, entry.offset + entry.size);
    for (const [type, expected] of Object.entries(payloads)) {
      const found = children.filter(box => box.type === type);
      assert.equal(found.length, 1, `Expected exactly one ${type} in the remuxed sample entry`);
      const { offset, size } = found[0];
      assert.deepEqual(buffer.subarray(offset + 8, offset + size), expected);
    }
    return;
  }
  assert.fail('The MediaSource did not receive a video initialization segment');
}
