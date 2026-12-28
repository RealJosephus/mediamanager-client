import assert from 'node:assert/strict';
import test from 'node:test';
import { BitmapTimeline, type BitmapUpdate } from '../../packages/libmedia-custom/src/embedded-bitmap.ts';
import { readRemoteSubtitle } from '../../packages/libmedia-custom/src/remote-subtitle.ts';
import { SupTimeline } from '../../packages/libmedia-custom/src/sup-timeline.ts';
import { presentationGraphics } from '../subtitles/bitmap-fixture.mjs';

const join = (...parts: Uint8Array[]) => Uint8Array.from(Buffer.concat(parts));
const segment = (type: number, ...body: number[]) => Uint8Array.of(type, body.length >> 8, body.length, ...body);
const pcs = (state: number, count: number, update = false) => segment(0x16,
  2, 208, 1, 224, 0x20, 0, 0, state, update ? 0x80 : 0, 0, count, ...(count ? [0, 1, 0, 0, 0, 10, 0, 20] : []));
const window = segment(0x17, 1, 0, 0, 10, 0, 20, 0, 1, 0, 1);
const palette = segment(0x14, 0, 0, 1, 235, 128, 128, 255);
const object = segment(0x15, 0, 1, 0, 0xc0, 0, 0, 7, 0, 1, 0, 1, 1, 0, 0);
const end = segment(0x80);
const graphic = [pcs(0x80, 1), window, palette, object, end];
const clear = [pcs(0, 0), end];

function record(pts: number, part: Uint8Array) {
  const header = new Uint8Array(10);
  const view = new DataView(header.buffer);
  header.set([0x50, 0x47]);
  view.setUint32(2, pts);
  view.setUint32(6, pts - 18000);
  return join(header, part);
}

function sup(pts: number, segments: Uint8Array[]) {
  // Preparation timestamps are deliberately unrelated to presentation.
  return join(...segments.map((part, i) => record(i ? 0x70000000 * i : pts, part)));
}

test('every split of a SUP display preserves its PCS clock and the embedded HDMV bytes', () => {
  const ticks = 342045;
  const bytes = sup(ticks, graphic);
  const update: BitmapUpdate = { generation: 1, format: 'pgs', packets: [
    { time: 3801, duration: 0, data: join(...graphic) },
  ], ended: true, invalid: false };
  const embedded = new BitmapTimeline(update);
  embedded.append(update, 0);
  for (let split = 1; split < bytes.length; split++) {
    const stream = new SupTimeline();
    stream.feed(bytes.subarray(0, split));
    stream.feed(new Uint8Array());
    assert.equal(stream.timeline.displays.length, 0);
    stream.feed(bytes.subarray(split));
    assert.deepEqual(stream.timeline.displays, embedded.displays);
    stream.finish();
    assert.deepEqual(stream.timeline.displays, embedded.displays);
  }
});

test('only presentation clocks advance the wrap counter, including a first PTS above 2^31', () => {
  const stream = new SupTimeline();
  const wrap = 2 ** 32;
  const ticks = [wrap - 180001, wrap + 16, wrap + 0x40000000, wrap + 0x80000000,
    wrap + 0xc0000000, 2 * wrap - 45, 2 * wrap + 45];
  for (const time of ticks) stream.feed(sup(time, graphic));
  stream.finish();
  assert.deepEqual([...stream.timeline.starts()], ticks.map(value => Math.round(value / 90)));
  assert.ok(stream.timeline.displays.every(display => display.epoch && !display.clear));
});

test('palette changes, explicit clears and terminal holds match embedded display semantics', () => {
  const stream = new SupTimeline();
  const recolor = [pcs(0, 0, true), segment(0x14, 0, 1, 1, 81, 240, 90, 128), end];
  const next = [pcs(0x40, 1), window, palette, object];
  stream.feed(join(sup(45000, graphic), sup(90000, recolor), sup(135000, clear)));
  assert.deepEqual([...stream.timeline.starts()], [500, 1000, 1500]);
  stream.feed(sup(180000, next));
  stream.finish();
  stream.finish();
  assert.deepEqual(stream.timeline.displays.map(cue => [cue.time, cue.duration, cue.epoch, cue.clear]), [
    [500, 0, true, false], [1000, 0, false, false], [1500, 0, false, true], [2000, 0, true, false],
  ]);
  assert.deepEqual(stream.timeline.displays[1]!.data, join(...recolor));
  assert.deepEqual(stream.timeline.displays[3]!.data, join(...next, end));
  assert.throws(() => stream.feed(sup(225000, clear)), /finished/);
});

test('one-byte reads append complete segments without retaining the reader or rebuilding the cue index', t => {
  const stream = new SupTimeline();
  const append = t.mock.method(stream.timeline, 'append');
  const starts = t.mock.method(stream.timeline, 'starts');
  const byte = new Uint8Array(1);
  const fixture = presentationGraphics();
  for (const value of fixture) {
    byte[0] = value;
    stream.feed(byte);
    byte[0] = 0;
  }
  stream.finish();
  // Two five-segment displays, two two-segment clears and a final flush.
  assert.equal(append.mock.callCount(), 15);
  assert.equal(starts.mock.callCount(), 0);
  assert.deepEqual([...stream.timeline.starts()], [0, 6000, 9000, 15000]);
  const whole = new SupTimeline();
  whole.feed(fixture);
  whole.finish();
  assert.deepEqual(stream.timeline.displays, whole.timeline.displays);
});

test('a remote SUP publishes complete displays across range boundaries and replays identically from the saved file', async () => {
  const fixture = Uint8Array.from(presentationGraphics({ cycles: 95 }));
  const remote = new SupTimeline(), local = new SupTimeline();
  const step = 1024 * 1024;
  let offset = 0;
  const file = await readRemoteSubtitle('https://media.example/selected.sup', 'sup',
    new AbortController().signal, undefined, chunk => remote.feed(chunk), async (_url, init) => {
      if (offset) {
        assert.ok(remote.timeline.displays.length > 0 && remote.timeline.displays.length < 380);
        assert.equal(remote.timeline.displays[0]!.time, 0);
      }
      const start = offset;
      offset = Math.min(fixture.length, offset + step);
      assert.equal(new Headers(init?.headers).get('Range'), 'bytes=' + start + '-' + (offset - 1));
      return new Response(fixture.slice(start, offset), { status: 206, headers: {
        'Content-Range': 'bytes ' + start + '-' + (offset - 1) + '/' + fixture.length, ETag: '"sup-1"',
      } });
    });
  remote.finish();
  assert.ok(offset === fixture.length && offset > step);
  const reader = file.stream().getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      local.feed(value);
    }
  } finally { reader.releaseLock(); }
  local.finish();
  assert.equal(local.timeline.displays.length, 380);
  assert.deepEqual(local.timeline.displays, remote.timeline.displays);
});

test('malformed transport, truncated segments and an unbounded display are rejected', () => {
  const header = record(0, pcs(0x80, 1));
  const bad = header.slice();
  bad[1] = 0;
  for (const partial of [header.slice(0, 1), header.slice(0, 12), header.slice(0, 13), header.slice(0, -1),
    join(sup(0, graphic), header.slice(0, 7))]) {
    const stream = new SupTimeline();
    stream.feed(partial);
    assert.throws(() => stream.finish(), /Incomplete/);
  }
  for (const input of [bad, record(0, end), record(0, segment(0x16, 0)), sup(0, [pcs(0, 0), segment(0x80, 1)]),
    sup(0, [pcs(0, 0), segment(0xf0)]), join(sup(0, graphic), record(1, object))]) {
    assert.throws(() => new SupTimeline().feed(input), /Invalid|Missing/);
  }
  assert.throws(() => new SupTimeline().finish(), /no cues/);
  const stream = new SupTimeline();
  stream.feed(header);
  const part = record(0, palette);
  for (let i = 1; i < 8192; i++) stream.feed(part);
  assert.throws(() => stream.feed(part), /display too large/);
});
