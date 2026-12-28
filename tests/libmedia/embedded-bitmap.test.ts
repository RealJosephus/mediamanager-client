import assert from 'node:assert/strict';
import test from 'node:test';
import { bitmapInk, watchSubtitleDensity } from '../../packages/libmedia-custom/src/subtitle-ink.ts';
import { BitmapTimeline, dvbDisplay, vobSubPacket, type BitmapUpdate } from '../../packages/libmedia-custom/src/embedded-bitmap.ts';
import { matroskaBitmaps, matroskaBitmapTimeline } from '../../packages/libmedia-custom/src/matroska-subtitles.ts';
import { matroskaElementHeader, parseMatroskaHeaderIndex } from '../../packages/libmedia-custom/src/matroska-cues.ts';
import { concat, ebmlElement, ebmlUint } from './ebml.ts';

const pgs: BitmapUpdate = { generation: 1, format: 'pgs', packets: [], ended: false, invalid: false };

test('paused layers share one display observer and release it after moving to another window', () => {
  function display() {
    const ticks = new Set<() => void>();
    return Object.assign(new EventTarget(), {
      document: new EventTarget(), devicePixelRatio: 1, ticks, matchMedia: () => new EventTarget(),
      setInterval(callback: () => void) { ticks.add(callback); return callback; },
      clearInterval(callback: () => void) { ticks.delete(callback); },
    });
  }
  const first = display(), next = display();
  const surface = Object.assign(new EventTarget(), { closest: () => null, ownerDocument: { defaultView: first } });
  const counts = [0, 0];
  const stop = counts.map((_, i) => watchSubtitleDensity(surface as unknown as HTMLElement, () => { counts[i] = counts[i]! + 1; }));
  assert.equal(first.ticks.size, 1);
  first.devicePixelRatio = 2;
  for (const tick of first.ticks) tick();
  first.dispatchEvent(new Event('resize'));
  assert.deepEqual(counts, [1, 1]);
  stop[0]!();
  surface.ownerDocument.defaultView = next;
  surface.dispatchEvent(new Event('subtitle-window-changed'));
  assert.deepEqual(counts, [1, 2]);
  assert.equal(first.ticks.size, 0);
  assert.equal(next.ticks.size, 1);
  stop[1]!();
  assert.equal(next.ticks.size, 0);
  next.devicePixelRatio = 2;
  next.dispatchEvent(new Event('resize'));
  assert.deepEqual(counts, [1, 2]);
});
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
    assert.deepEqual(timeline.displays[1]!.data, clear);
    assert.deepEqual(timeline.displays.map(cue => cue.time), [-45, 550]);
  }
});

test('a seek publishes a complete bitmap history without flashing earlier compositions', () => {
  const timeline = new BitmapTimeline(pgs);
  const display = Uint8Array.of(...pcs(), ...end);
  const clear = Uint8Array.of(...pcs(false), ...end);
  assert.deepEqual([...timeline.push({ ...pgs, packets: [packet(0, display)], preroll: true }, 7000)], []);
  assert.deepEqual([...timeline.push({ ...pgs, packets: [packet(2000, display)], preroll: true }, 7000)], []);
  assert.deepEqual([...timeline.push({ ...pgs, packets: [packet(6000, clear)] }, 7000)], [0, 2000, 6000]);
  assert.equal(timeline.displays.at(-1)?.clear, true);
  assert.deepEqual(timeline.displays[0]!.data, display);
  assert.deepEqual([...timeline.push({ ...pgs, packets: [packet(9000, display)] }, 10000)], [0, 2000, 6000, 9000]);
});

test('bitmap snapshots distinguish an appended clear from a same-time replacement or a reordered epoch', () => {
  const timeline = new BitmapTimeline(pgs);
  const display = Uint8Array.of(...pcs(), ...end), clear = Uint8Array.of(...pcs(false), ...end);
  const append = (time: number, data: Uint8Array<ArrayBuffer>) => timeline.append({ ...pgs, packets: [packet(time, data)] }, 0);
  append(500, display);
  assert.equal(timeline.takeUnchangedBefore(), 500);
  append(6000, clear);
  append(9000, display);
  assert.equal(timeline.takeUnchangedBefore(), 6000);
  assert.equal(timeline.takeUnchangedBefore(), Infinity);
  append(500, clear);
  assert.equal(timeline.takeUnchangedBefore(), 500);
  append(100, display);
  assert.equal(timeline.takeUnchangedBefore(), 100);
  assert.deepEqual([...timeline.starts()], [100, 500, 500, 6000, 9000]);
  timeline.push(pgs, 69000);
  assert.equal(timeline.takeUnchangedBefore(), -Infinity);
});

test('PGS acquisition points release earlier objects only after the delayed replay window', () => {
  const track = new BitmapTimeline(pgs);
  const display = (time: number, state: number) => {
    const data = Uint8Array.of(...pcs(), ...end);
    data[10] = state;
    return packet(time, data);
  };
  track.push({ ...pgs, packets: [display(0, 0x80), display(9000, 0x40), display(11000, 0)] }, 0);
  assert.deepEqual(track.displays.map(cue => cue.epoch), [true, true, false]);
  assert.deepEqual([...track.push(pgs, 68999)], [0, 9000, 11000]);
  assert.deepEqual([...track.push(pgs, 69000)], [9000, 11000]);
  assert.deepEqual([...track.push(pgs, 81000)], [9000, 11000]);
  assert.equal(track.displays[1]!.time, 11000);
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

test('MKS sidecars resolve late Cluster clocks, signed offsets and durations without sharing a damaged language', async () => {
  const field = (id: number, ...parts: Uint8Array[]) => ebmlElement([id], concat(...parts));
  const value = (id: number, n: number) => field(id, ebmlUint(n));
  const stream = (id: number) => field(0xae, value(0xd7, id), value(0x83, 17), field(0x86, new TextEncoder().encode('S_VOBSUB')),
    ebmlElement([0x56, 0xaa], ebmlUint(10_000_000)), ebmlElement([0x23, 0x31, 0x4f], Uint8Array.of(0x3f, 0xc0, 0, 0)));
  const tracks = ebmlElement([0x16, 0x54, 0xae, 0x6b], concat(stream(1), stream(2)));
  const info = ebmlElement([0x15, 0x49, 0xa9, 0x66], ebmlElement([0x2a, 0xd7, 0xb1], ebmlUint(2_000_000)));
  const data = Uint8Array.of(0xa6, 0xec, 0x1f, 0x43, 0xb6, 0x75, 0xff);
  const block = (track: number) => field(0xa1, Uint8Array.of(0x80 | track, 255, 246, 0), data);
  const length = value(0x9b, 245), clock = value(0xe7, 500);
  const group = field(0xa0, length, block(1));
  const cluster = (...fields: Uint8Array[]) => ebmlElement([0x1f, 0x43, 0xb6, 0x75], concat(...fields));
  const file = (...children: Uint8Array[]) => new Uint8Array(ebmlElement([0x18, 0x53, 0x80, 0x67], concat(info, tracks, ...children)));
  const flowing = Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0xff);
  const tags = ebmlElement([0x12, 0x54, 0xc3, 0x67], new Uint8Array());
  for (const bad of [concat(length, length), field(0x9b, new Uint8Array(9)), field(0x9b, Uint8Array.of(32, 0, 0, 0, 0, 0, 1))]) {
    const other = field(0xa0, block(2), bad);
    for (const first of [cluster(group, other, clock), concat(flowing, group, other, clock)]) {
      const source = file(first, tags, cluster(value(0xe7, 1500), field(0xa0, block(1), length)));
      const { timeline, starts } = await matroskaBitmapTimeline(source, 1);
      assert.deepEqual([...starts], [960, 2960]);
      assert.deepEqual(timeline.displays.map(row => row.duration), [735, 735]);
      assert.deepEqual(timeline.displays[0]!.data, data);
      await assert.rejects(matroskaBitmapTimeline(source, 2), /duration/);
    }
  }
  for (const invalid of [cluster(group), cluster(clock, group, clock), cluster(group, clock, length),
    cluster(clock, field(0xa0, block(1), block(1))), cluster(clock, group, Uint8Array.of(0))]) {
    await assert.rejects(matroskaBitmapTimeline(file(invalid), 1), /timestamp|Cluster|BlockGroup/);
  }
});

test('a DVD packet is rewrapped as a single Matroska track with unmodified codec-private and SPU bytes', async () => {
  const privateData = new TextEncoder().encode('size: 720x480\npalette: ' + 'ffffff,'.repeat(15) + '000000\n');
  for (const size of [125, 127, 128, 16383, 16384, 64000]) {
    const data = new Uint8Array(size).fill(0xa6);
    const file = vobSubPacket(privateData, packet(3000, data, 5000));
    assert.deepEqual(matroskaBitmaps(file).map(track => [track.number, track.format]), [[1, 'vobsub']]);
    await assert.rejects(matroskaBitmapTimeline(file, 2), /Unknown/);
    const { timeline, starts } = await matroskaBitmapTimeline(file);
    assert.deepEqual(timeline.header, privateData);
    assert.deepEqual(starts, Float64Array.of(0));
    assert.deepEqual(timeline.displays[0]!.data, data);
    assert.equal(timeline.displays[0]!.duration, 5000);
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

test('retains DVB composition and ancillary pages, timeouts, clear events and 90 kHz acquisition time', () => {
  const update: BitmapUpdate = { ...pgs, format: 'dvb', header: Uint8Array.of(0, 3, 0, 7) };
  const page = [15, 16, 0, 3, 0, 8, 2, 4, 1, 0, 0, 80, 0, 50];
  const ancillary = [15, 18, 0, 7, 0, 2, 1, 0];
  const end = [15, 128, 0, 3, 0, 0];
  const first = Uint8Array.of(32, 0, 15, 16, 0, 8, 0, 2, 0, 0, ...page, ...ancillary, ...end, 255);
  const clear = Uint8Array.of(15, 16, 0, 3, 0, 2, 0, 0, ...end);
  for (let split = 3; split < first.length; split++) {
    const track = new BitmapTimeline(update);
    const starts = track.push({ ...update, ended: true, packets: [packet(5000, first.slice(0, split)),
      packet(5000, first.slice(split)), packet(6100, clear)] }, 5000);
    assert.deepEqual(starts, Float64Array.of(5000, 6100));
    const display = track.displays[0]!;
    assert.equal(display.epoch, true);
    assert.equal(display.duration, 2000);
    assert.equal(display.clear, false);
    assert.deepEqual(display.data, Uint8Array.of(...page, ...ancillary, ...end));
    assert.equal(track.displays[1]!.clear, true);
    const framed = dvbDisplay(track.displays[1]!, display.time);
    assert.deepEqual(framed.slice(0, 2), Uint8Array.of(68, 86));
    assert.equal(new DataView(framed.buffer).getUint32(2), 99000);
    assert.equal(new DataView(framed.buffer).getUint32(6), clear.length);
  }
});

test('coverage preserves holes and translucent strokes and bounds excessive fragmentation', () => {
  const pixels = Uint8ClampedArray.from([0, 1, 255, 0, 4, 0, 0, 0, 0, 1].flatMap(a => [220, 220, 220, a]));
  assert.deepEqual(bitmapInk(pixels, 5, 2), Int32Array.of(1, 0, 3, 1, 4, 0, 5, 2));
  const mask = ['.##.#', '....#', '.##..', '.#..#', '.#..#'];
  const rgba = Uint8ClampedArray.from([...mask.join('')].flatMap(c => [0, 0, 0, c === '#' ? 1 : 0]));
  const runs = bitmapInk(rgba, 5, 5);
  // Only identical spans on consecutive rows may coalesce. Verify exact
  // single coverage, including the gap and the change in span width.
  const covered = new Uint8Array(25);
  for (let i = 0; i < runs.length; i += 4) {
    for (let y = runs[i + 1]!; y < runs[i + 3]!; y++) {
      for (let x = runs[i]!; x < runs[i + 2]!; x++) {
        const index = y * 5 + x;
        covered[index] = covered[index]! + 1;
      }
    }
  }
  assert.deepEqual(covered, Uint8Array.from([...mask.join('')], c => Number(c === '#')));
  const large = new Uint8ClampedArray(512 * 512 * 4);
  large.fill(255);
  assert.deepEqual(bitmapInk(large, 512, 512), Int32Array.of(0, 0, 512, 512));
  large.fill(0);
  for (let y = 0; y < 512; y++) for (let x = y % 2; x < 512; x += 2) large[4 * (y * 512 + x) + 3] = 255;
  const rects = bitmapInk(large, 512, 512);
  assert.equal(rects.length, 512 * 4);
  assert.deepEqual(rects.slice(-4), Int32Array.of(1, 511, 512, 512));
});
