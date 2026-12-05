import assert from 'node:assert/strict';

const payloads = {
  mdcv: Buffer.from('21349baa199608fc8a4839083d1340420098968000000032', 'hex'),
  clli: Buffer.from('03e80190', 'hex'),
};

export function boxes(data, start, end) {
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

// These fixtures have one video track. A reader must resolve a trun duration
// against tfhd and trex even when ffprobe omits duration_time for VP9.
export function fragmentSampleDurations(file) {
  const top = boxes(file, 0, file.length);
  const children = parent => boxes(file, parent.offset + 8, parent.offset + parent.size);
  const child = (parent, name) => children(parent).find(box => box.type === name);
  const movie = top.find(box => box.type === 'moov');
  const media = child(child(child(movie, 'trak'), 'mdia'), 'mdhd');
  const timescale = file.readUInt32BE(media.offset + (file[media.offset + 8] === 1 ? 28 : 20));
  const trackDefault = file.readUInt32BE(child(child(movie, 'mvex'), 'trex').offset + 20);
  assert.ok(timescale > 0);
  const durations = [];
  for (const fragment of top.filter(box => box.type === 'moof')) {
    const track = child(fragment, 'traf'), header = child(track, 'tfhd');
    const flags = file.readUIntBE(header.offset + 9, 3);
    const durationAt = header.offset + 16 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
    const fallback = flags & 8 ? file.readUInt32BE(durationAt) : trackDefault;
    for (const run of children(track).filter(box => box.type === 'trun')) {
      const fields = file.readUIntBE(run.offset + 9, 3), count = file.readUInt32BE(run.offset + 12);
      let at = run.offset + 16 + (fields & 1 ? 4 : 0) + (fields & 4 ? 4 : 0);
      const stride = [0x100, 0x200, 0x400, 0x800].filter(flag => fields & flag).length * 4;
      assert.equal(at + count * stride, run.offset + run.size);
      for (let i = 0; i < count; i++, at += stride) {
        const duration = fields & 0x100 ? file.readUInt32BE(at) : fallback;
        assert.ok(duration > 0, `Missing duration for sample ${durations.length}`);
        durations.push(duration / timescale);
      }
    }
  }
  return durations;
}

function sampleEntryPath(data, entry) {
  const path = [];
  let children = boxes(data, 0, data.length);
  for (const type of ['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd', entry]) {
    const box = children.find(child => child.type === type);
    if (!box) return [];
    path.push(box);
    if (type !== entry) {
      children = boxes(data, box.offset + (type === 'stsd' ? 16 : 8), box.offset + box.size);
    }
  }
  return path;
}

export function withHdrBoxes(file, { sourceEntry = 'vp09', entry = sourceEntry, extra = {} } = {}) {
  const path = sampleEntryPath(file, sourceEntry);
  assert.ok(path.length, `Expected a ${sourceEntry} sample entry in the generated MP4`);
  const added = Buffer.concat(Object.entries({ ...payloads, ...extra }).map(([type, payload]) => {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(8 + payload.length);
    header.write(type, 4);
    return Buffer.concat([header, payload]);
  }));
  const leaf = path.at(-1), at = leaf.offset + leaf.size;
  const input = Buffer.concat([file.subarray(0, at), added, file.subarray(at)]);
  input.write(entry, leaf.offset + 4, 4, 'ascii');
  for (const box of path) input.writeUInt32BE(box.size + added.length, box.offset);
  return input;
}

export function verifyHdrBoxes(appendBuffers, { entry: sampleEntry = 'vp09', extra = {} } = {}) {
  for (const bytes of appendBuffers) {
    const buffer = Buffer.from(bytes);
    const entry = sampleEntryPath(buffer, sampleEntry).at(-1);
    if (!entry) continue;
    const children = boxes(buffer, entry.offset + 86, entry.offset + entry.size);
    for (const [type, expected] of Object.entries({ ...payloads, ...extra })) {
      const found = children.filter(box => box.type === type);
      assert.equal(found.length, 1, `Expected exactly one ${type} in the remuxed sample entry`);
      const { offset, size } = found[0];
      assert.deepEqual(buffer.subarray(offset + 8, offset + size), expected);
    }
    return;
  }
  assert.fail(`No initialization segment contained the expected ${sampleEntry} sample entry`);
}
