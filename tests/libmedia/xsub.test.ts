import assert from 'node:assert/strict';
import test from 'node:test';
import { xsubFrame, xsubTiming } from '../../packages/libmedia-custom/src/xsub.ts';

const ascii = (text: string) => new TextEncoder().encode(text);
const header = (tag: 'DXSB' | 'DXSA' = 'DXSB', w = 720, h = 480) => {
  const box = new Uint8Array(12);
  box.set(ascii(tag));
  const view = new DataView(box.buffer);
  view.setUint32(4, w, true);
  view.setUint32(8, h, true);
  return box;
};
function packet(width: number, height: number, rows: number[], alpha: number[] = []) {
  const data = new Uint8Array(53 + alpha.length + rows.length);
  const view = new DataView(data.buffer);
  data.set(ascii('[01:23:59.875-01:24:02.103]'));
  // Deliberately bogus field offset from an older muxer. Only the coded
  // dimensions and the sequential, byte-aligned fields determine the pixels.
  [width, height, 300, 410, 299 + width, 409 + height, 0xffff].forEach((value, i) => view.setUint16(27 + i * 2, value, true));
  data.set([1, 2, 3, 240, 56, 23, 80, 90, 100, 25, 30, 200, ...alpha, ...rows], 41);
  return data;
}

test('XSUB absolute display positions cross a minute boundary and keep millisecond precision', () => {
  const data = packet(2, 1, [0x90]);
  assert.deepEqual(xsubTiming(data), { time: 5039875, duration: 2228 });
  data.set(ascii('[99:59:58.999-99:59:59.999]'));
  assert.deepEqual(xsubTiming(data), { time: 359998999, duration: 1000 });
  for (const tag of ['[01:23:59.875-01:23:59.875]', '[01:23:59.875-00:00:00.000]', '[01:23:59.875-01:60:09.100]',
    '[01:2x:59.875-01:24:00.000]', '[01:23:59,875-01:24:00.000]', '[01:23:59.875/01:24:00.000]', '[01:23:59.875-01:24']) {
    assert.throws(() => xsubTiming(ascii(tag)), /XSUB/);
  }
});

test('DXSB restores odd-height interlacing, transparent index zero and straight RGB for each row', () => {
  // 0,1,1,0 on row 0, then solid 3 on row 2 followed by solid 2 on row 1.
  const data = packet(4, 3, [0x49, 0x40, 0x13, 0x12]);
  const frame = xsubFrame(header(), data)!;
  assert.deepEqual(frame.bounds, { x: 300, y: 410, width: 4, height: 3 });
  assert.deepEqual([frame.screenWidth, frame.screenHeight], [720, 480]);
  const ink = [[0, 0, 0, 0], [240, 56, 23, 255], [80, 90, 100, 255], [25, 30, 200, 255]];
  assert.deepEqual([...frame.imageData.data], [0, 1, 1, 0, 2, 2, 2, 2, 3, 3, 3, 3].flatMap(i => ink[i]!));
  assert.equal(xsubFrame(header(), packet(4, 2, [0x10, 0x10])), undefined);
});

test('DXSA keeps the four authored opacity entries independently for simultaneous tracks and subarrays', () => {
  const data = packet(4, 1, [0x45, 0x67], [32, 127, 0, 219]);
  const tag = header('DXSA');
  const pad = (v: Uint8Array) => Uint8Array.of(9, ...v, 7).subarray(1, v.length + 1);
  const first = xsubFrame(pad(tag), pad(data))!;
  const second = xsubFrame(header(), packet(4, 1, [0x49, 0x40]))!;
  assert.deepEqual([...first.imageData.data], [1, 2, 3, 32, 240, 56, 23, 127, 0, 0, 0, 0, 25, 30, 200, 219]);
  assert.deepEqual([...second.imageData.data], [240, 56, 23, 255, 240, 56, 23, 255]);
  assert.deepEqual([second.offsetX, second.offsetY, second.imageData.width, second.imageData.height], [301, 410, 2, 1]);
  assert.equal(xsubFrame(tag, packet(4, 1, [0x45, 0x67], [0, 0, 0, 0])), undefined);
});

test('XSUB decodes runs of all four lengths, fill-to-end, row padding and canvas clipping', () => {
  // One short run, four background pixels, 16 colour 2, 64 colour 3,
  // then colour 1 until the right edge, with nibble boundaries crossing bytes.
  const frame = xsubFrame(header('DXSB', 400, 480),
    packet(106, 1, [0x51, 0x00, 0x42, 0x01, 0x03, 0x00, 0x01]))!;
  const pixel = (column: number) => [...frame.imageData.data.subarray(4 * column, 4 * (column + 1))];
  assert.equal(frame.imageData.width, 100);
  assert.deepEqual(pixel(0), [240, 56, 23, 255]);
  assert.deepEqual(pixel(4), [0, 0, 0, 0]);
  assert.deepEqual(pixel(5), [80, 90, 100, 255]);
  assert.deepEqual(pixel(20), [80, 90, 100, 255]);
  assert.deepEqual(pixel(21), [25, 30, 200, 255]);
  assert.deepEqual(pixel(84), [25, 30, 200, 255]);
  assert.deepEqual(pixel(85), [240, 56, 23, 255]);
  assert.deepEqual(pixel(99), [240, 56, 23, 255]);
});

test('XSUB rejects invalid codec tags, oversized surfaces and truncated headers or colour runs', () => {
  const data = packet(4, 3, [0x49, 0x40, 0x13, 0x12]);
  for (let n = 0; n < data.length; n++) assert.throws(() => xsubFrame(header(), data.subarray(0, n)), /XSUB/);
  const bad = header();
  bad[3] = 67;
  for (const tag of [bad, header().subarray(1), header('DXSA'), header('DXSB', 0), header('DXSB', 300)])
    assert.throws(() => xsubFrame(tag, data), /XSUB/);
  for (const cue of [packet(0, 1, [0x40]), packet(65535, 65535, [0x40]), packet(8, 1, [0x00])])
    assert.throws(() => xsubFrame(header(), cue), /XSUB/);
});
