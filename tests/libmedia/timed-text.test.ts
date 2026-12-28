import assert from 'node:assert/strict';
import test from 'node:test';
import { documentSamples, type ReadDocuments } from '../../packages/libmedia-custom/src/document-samples.ts';
import { scrollProgress, timedTextHeader, timedTextSample } from '../../packages/libmedia-custom/src/timed-text.ts';

function u16(value: number) { const result = Buffer.alloc(2); result.writeUInt16BE(value & 65535); return result; }
function u32(value: number) { const result = Buffer.alloc(4); result.writeUInt32BE(value >>> 0); return result; }
function atom(type: string, ...parts: Buffer[]) {
  const data = Buffer.concat(parts);
  return Buffer.concat([u32(data.length + 8), Buffer.from(type, 'ascii'), data]);
}
const style = (from: number, to: number, face = 0, color = 0xffffffff) =>
  Buffer.concat([u16(from), u16(to), u16(1), Buffer.from([face, 24]), u32(color)]);
const flags = 0x20000 | 0x800;
const header = Buffer.concat([
  u32(flags), Buffer.from([1, 255]), u32(0x00000080), u16(12), u16(8), u16(112), u16(208), style(0, 0),
  atom('ftab', u16(1), u16(1), Buffer.from([9]), Buffer.from('Monospace')),
]);
const sample = (value: string, ...parts: Buffer[]) => {
  const text = Buffer.from('\ufeff' + value, 'utf16le').swap16();
  return Buffer.concat([u16(text.length), text, ...parts]);
};
const layout = { width: 320, height: 180, left: 15, top: 5, timescale: 90000 };

test('tx3g carries global styling, range styling, independent highlight clocks and vertical boxes', () => {
  const base = timedTextHeader(header);
  assert.equal(base.flags, flags);
  assert.deepEqual([base.horizontal, base.vertical, base.fonts.get(1)], [1, -1, 'Monospace']);
  assert.deepEqual(base.box, { top: 12, left: 8, bottom: 112, right: 208 });
  const result = timedTextSample(sample('\u6b4c\ud83d\udc27AB',
    atom('test', u16(0)), atom('tbox', u16(9), u16(5), u16(160), u16(290)),
    atom('styl', u16(1), style(1, 3, 7, 0xff0000af)), atom('twrp', Buffer.of(1)),
    atom('href', u16(1), u16(2), Buffer.of(8), Buffer.from('about:xx'), Buffer.of(0)),
    atom('blnk', u16(2), u16(3)), atom('hclr', u32(0x00ff00ff)), atom('hlit', u16(3), u16(4)),
    atom('krok', u32(22500), u16(2), u32(90000), u16(0), u16(2), u32(180000), u16(2), u16(4)),
    atom('dlay', u32(45000))), base, 90000, 3000);
  assert.deepEqual(result.times, [0, 250, 1000, 2000]);
  assert.deepEqual(result.karaoke, [
    { from: 0, to: 2, start: 250, end: 1000 }, { from: 0, to: 4, start: 1000, end: 2000 },
  ]);
  assert.equal(result.wrap, true);
  assert.equal(result.delay, 500);
  assert.deepEqual(result.box, { top: 9, left: 5, bottom: 160, right: 290 });
  assert.equal(result.color, '#00ff00ff');
  assert.deepEqual(result.runs.map(r => [r.text, r.style.face, r.style.color, r.blink, r.highlight]), [
    ['\u6b4c', 0, '#ffffffff', false, false], ['\ud83d\udc27', 7, '#ff0000af', false, false],
    ['A', 7, '#ff0000af', true, false], ['B', 0, '#ffffffff', false, true],
  ]);
  assert.deepEqual([0, 500, 1000, 1500, 2000, 2500].map(t => scrollProgress(96, t, 2500, 500)), [-1, -0.5, 0, 0, 0.5, 1]);
  assert.equal(scrollProgress(32, 500, 1500, 500), -0.5);
  assert.equal(scrollProgress(64, 1000, 1500, 500), 0.5);
});

test('out of range sample atoms never bleed into a later modifier or packet', () => {
  const base = timedTextHeader(header);
  const parse = (data: Uint8Array) => timedTextSample(data, base, 1000, 1500);
  assert.deepEqual(parse(Uint8Array.of(0, 0)).runs, []);
  for (const data of [
    sample('test', atom('styl', u16(1), style(0, 5))), sample('AB', atom('blnk', u16(1)), atom('hlit', u16(0), u16(1))),
    sample('test', atom('krok', u32(500), u16(1), u32(100), u16(1), u16(2))),
    sample('X', u32(12), Buffer.from('hclr'), Buffer.of(1)), Buffer.of(0, 4, 0), Buffer.of(0, 1, 0xff),
  ]) assert.throws(() => parse(data));
});

test('future samples, repeated clears and a backwards seek use only their own descriptions', () => {
  let batch: ReturnType<ReadDocuments> = { format: 'tx3g', generation: 1, layout, header, invalid: false,
    packets: [{ time: 3000, duration: 2000, data: sample('second') }, { time: 0, duration: 1000, data: sample('first') }],
    preroll: true, ended: false };
  const stream = documentSamples(() => { const result = batch; batch = null; return result; }, new AbortController().signal, () => {});
  assert.equal(stream.current(0), undefined);
  batch = { format: 'tx3g', generation: 1, invalid: false, packets: [], ended: true };
  const first = stream.current(0)!;
  assert.equal(first.origin, 0);
  assert.equal(first.doc, stream.current(999)!.doc);
  // The replay and live queues can both supply the same timestamp. A
  // replacement must not move this packet beyond its already queued successor.
  batch = { format: 'tx3g', generation: 1, invalid: false, ended: true,
    packets: [{ time: 0, duration: 1500, data: sample('replacement') }] };
  const replacement = stream.current(1000)!;
  assert.equal(replacement.origin, 0);
  assert.notEqual(replacement.id, first.id);
  assert.equal(stream.current(1500), undefined);
  assert.equal(stream.current(3200)!.origin, 3000);
  batch = { format: 'tx3g', generation: 2, invalid: false, header, layout, ended: true,
    packets: [{ time: 0, duration: 1000, data: sample('new') }] };
  stream.resume();
  const next = stream.current(500)!;
  assert.notEqual(next.doc, first.doc);
  assert.notEqual(next.id, first.id);
  assert.equal(stream.current(3200), undefined);
});
