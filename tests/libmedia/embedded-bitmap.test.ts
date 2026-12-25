import assert from 'node:assert/strict';
import test from 'node:test';
import { BitmapTimeline, pgsDisplay, vobSubPacket, type BitmapUpdate } from '../../packages/libmedia-custom/src/embedded-bitmap.ts';
import { matroskaElementHeader, parseMatroskaHeaderIndex } from '../../packages/libmedia-custom/src/matroska-cues.ts';

const pgs: BitmapUpdate = { generation: 1, format: 'pgs', packets: [], ended: false, invalid: false };
const pcs = (visible = true) => Uint8Array.of(0x16, 0, visible ? 19 : 11, 0x02, 0xd0, 0x01, 0xe0, 0x20, 0, 0,
  visible ? 0x80 : 0, 0, 0, visible ? 1 : 0, ...(visible ? [0, 0, 0, 0, 0, 100, 0, 10] : []));
const end = Uint8Array.of(0x80, 0, 0);
const packet = (time: number, data: Uint8Array<ArrayBuffer>, duration = 0) => ({ time, data, duration });

test('assembles split PGS headers, payloads, timestamps and explicit clears without losing the presentation clock', () => {
  const first = Uint8Array.of(...pcs(), ...end);
  const clear = Uint8Array.of(...pcs(false), ...end);
  for (let split = 1; split < first.length; split++) {
    const timeline = new BitmapTimeline(pgs);
    assert.deepEqual(timeline.push({ ...pgs, packets: [packet(-45, first.slice(0, split))] }, 0), new Float64Array());
    const starts = timeline.push({ ...pgs, packets: [packet(20, first.slice(split)), packet(550, clear)], ended: true }, 0);
    assert.deepEqual([...starts], [-45, 550]);
    assert.deepEqual(timeline.displays[0]!.data, first);
    assert.ok(timeline.displays[0]!.epoch);
    assert.ok(timeline.displays[1]!.clear);
    const stream = pgsDisplay(timeline.displays[1]!, -45);
    assert.equal(new DataView(stream.buffer).getUint32(2), 595 * 90);
    assert.equal(new DataView(stream.buffer).getUint32(6), 595 * 90);
    assert.deepEqual(stream.slice(10, -13), pcs(false));
    assert.deepEqual(stream.slice(-3), end);
  }
});

test('retains the active palette epoch until a later epoch is safe to use and rejects incomplete data', () => {
  const track = new BitmapTimeline(pgs);
  const add = (time: number, position: number, visible = true) =>
    track.push({ ...pgs, packets: [packet(time, Uint8Array.of(...pcs(visible), ...end))] }, position);
  add(0, 0);
  add(1000, 0, false);
  assert.deepEqual([...add(80000, 78000)], [0, 1000, 80000]);
  assert.deepEqual([...add(150000, 149000)], [80000, 150000]);
  assert.throws(() => track.push({ ...pgs, invalid: true }, 0), /Invalid/);
  assert.throws(() => track.push({ ...pgs, packets: [packet(151000, Uint8Array.of(0x16, 1))], ended: true }, 0), /Incomplete/);
});

test('a DVD packet is rewrapped as a single Matroska track with unmodified codec-private and SPU bytes', () => {
  const privateData = new TextEncoder().encode('size: 720x480\npalette: ' + 'ffffff,'.repeat(15) + '000000\n');
  for (const size of [125, 127, 128, 16383, 16384, 64000]) {
    const data = new Uint8Array(size).fill(0xa6);
    const file = vobSubPacket(privateData, packet(3000, data, 5000));
    const root = matroskaElementHeader(file)!;
    assert.equal(root.id, 0x1a45dfa3);
    const segment = matroskaElementHeader(file.subarray(root.headerLength + root.payloadLength))!;
    assert.equal(segment.id, 0x18538067);
    assert.equal(root.headerLength + root.payloadLength + segment.headerLength + segment.payloadLength, file.length);
    const index = parseMatroskaHeaderIndex(file, file.length);
    assert.equal(index?.tracks?.[0]?.number, 1);
    assert.equal(index?.tracks?.[0]?.type, 17);
    assert.equal(index?.timestampScaleNs, 1000000);
    const bytes = Buffer.from(file);
    assert.ok(bytes.includes(Buffer.from(privateData)));
    assert.ok(bytes.includes(Buffer.from(data)));
  }
});
