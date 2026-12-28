import assert from 'node:assert/strict';
import test from 'node:test';
import { captionGroup, downloadedGlyphs } from '../../packages/libmedia-custom/src/arib-data.ts';
import { AribTimeline } from '../../packages/libmedia-custom/src/arib-caption.ts';
import { b24Group, b24Statement, bitmap, management } from '../subtitles/transport-fixture.mjs';

const header = (tag: number, profile = 0) => Uint8Array.from([tag, profile, ...management]);
const packet = (time: number, data: Uint8Array<ArrayBuffer>) => ({ time, duration: 0, data });
const update = (...packets: ReturnType<typeof packet>[]) => ({
  generation: 1, format: 'arib' as const, invalid: false, ended: false, packets,
});
class Inspect extends AribTimeline {
  screen(time: number) { return this.previous(time); }
}

test('reassembles management DRCS across links and rejects bad checksums and unit lengths', () => {
  const part = b24Group(0, management.subarray(5, 23), 0, 1);
  const last = b24Group(0, management.subarray(23, -2), 1, 1);
  const caption = captionGroup(Uint8Array.from([...part, ...last]));
  assert.deepEqual(caption, captionGroup(management));
  assert.equal(downloadedGlyphs(caption), 16);
  assert.throws(() => captionGroup(part));
  const corrupt = management.slice();
  corrupt[6] = 3;
  assert.throws(() => captionGroup(corrupt));
  assert.throws(() => captionGroup(b24Group(4, [0x3f, 0, 0, 5, 0x1f, 0x20, 0, 0, 1])));
  assert.throws(() => new AribTimeline(header(2)));
});

test('indexed graphics have a screen origin independent of the text cursor and survive repeated management', () => {
  const timeline = new Inspect(header(0));
  const digits = b24Statement(0, [0x0c, 0x1c, 0x42, 0x43], [bitmap()]);
  assert.deepEqual([...timeline.push(update(packet(100, digits)), 150)], [100]);
  assert.equal(timeline.unchangedBefore, 100);
  const mark = timeline.screen(150)!.marks[0]!;
  assert.equal(mark.tag, 'Bitmap');
  assert.deepEqual([mark.x_position, mark.y_position], [440, 452]);
  const view = new DataView(mark.binary);
  assert.deepEqual([view.getUint32(16), view.getUint32(20)], [28, 16]);
  timeline.push(update(packet(200, management)), 200);
  assert.equal(timeline.unchangedBefore, Infinity);
  assert.equal(timeline.screen(200)!.marks[0], mark);
  timeline.push(update(packet(300, b24Statement(0, [0x0c]))), 250);
  assert.equal(timeline.unchangedBefore, 300);
  assert.equal(timeline.screen(299)!.marks[0], mark);
  assert.equal(timeline.screen(300), undefined);
});

test('one-seg uses G0 downloaded glyphs while full-seg designates them explicitly', () => {
  for (const profile of [0, 1]) {
    const timeline = new Inspect(header(0, profile));
    const designation = profile ? [] : [0x1b, 0x28, 0x20, 0x41];
    const cue = b24Statement(0, [0x0c, 0x1c, 0x42, 0x43, 0x82, ...designation, 0x21]);
    const starts = timeline.push(update(packet(100, cue), packet(200, management)), 250);
    assert.deepEqual([...starts], [100]);
    const screen = timeline.screen(250)!;
    assert.deepEqual(screen.plane, profile ? [320, 180] : [960, 540]);
    const glyph = screen.marks[0]!;
    assert.equal(glyph.tag, 'DRCS');
    assert.deepEqual(glyph.state.position, profile ? [60, 71] : [120, 179]);
    assert.deepEqual([...new Uint8Array(glyph.binary)], [255, 129, 165, 165, 129, 189, 129, 255]);
  }
});

test('independent UCS updates preserve position, colour, delayed clears and seek generations', () => {
  const timeline = new Inspect(header(3));
  const sentence = b24Statement(3, Buffer.from('\f\x1c\x47\x48\u0086Ol\u00e1\u009d \x54\f'));
  const other = b24Statement(0, [0x0c]);
  const first = update(packet(200, sentence), packet(400, other), packet(1000, management));
  assert.deepEqual([...timeline.push({ ...first, preroll: true }, 1200)], []);
  assert.deepEqual([...timeline.push(update(), 1200)], [200, 2200]);
  assert.equal(timeline.screen(199), undefined);
  const marks = timeline.screen(2199)!.marks;
  assert.deepEqual(marks.map(mark => mark.tag === 'Character' && mark.character), ['O', 'l', '\u00e1']);
  assert.deepEqual(marks[0]!.state.position, [320, 479]);
  assert.equal(marks[0]!.state.foreground, 6);
  assert.equal(timeline.screen(2200), undefined);
  const restored = new Inspect(header(3));
  restored.push(update(packet(200, sentence)), 1500);
  assert.deepEqual(restored.screen(1500), timeline.screen(1500));
  restored.push(update(packet(2100, b24Statement(3, Buffer.from('\fNext')))), 2100);
  assert.equal(restored.screen(2200)!.marks.length, 4);
  assert.equal(timeline.screen(2200), undefined);
});

test('a fragmented transport replay leaves the visible B24 display and its timed clear intact', () => {
  const timeline = new Inspect(header(3));
  const first = packet(0, management);
  const text = packet(200, b24Statement(3, Buffer.from('\fHello\u009d \x54\f')));
  const last = packet(1000, management);
  assert.deepEqual([...timeline.push(update(first, text, last), 416)], [200, 2200]);
  const visible = timeline.screen(416);
  assert.ok(visible);
  for (const repeated of [first, text, last]) {
    const copy = packet(repeated.time, Uint8Array.from(repeated.data));
    assert.deepEqual([...timeline.push(update(copy), 416)], [200, 2200]);
    assert.equal(timeline.unchangedBefore, Infinity);
    assert.equal(timeline.screen(416), visible);
    assert.equal(timeline.screen(2200), undefined);
  }
  timeline.push(update(first, packet(200, b24Statement(3, Buffer.from('\fNext')))), 416);
  assert.equal(timeline.unchangedBefore, 200);
  assert.equal(timeline.screen(416)!.marks.length, 4);
  assert.equal(timeline.screen(2200), timeline.screen(416));
  const advance = packet(300, b24Statement(3, Buffer.from('!')));
  timeline.push(update(advance, advance), 416);
  assert.equal(timeline.screen(416)!.marks.length, 6);
});

test('roll-up scrolls within the active area and vertical captions advance by column', () => {
  const channel = (format: number, rollup: number) => new Inspect(Uint8Array.from([0, 0,
    ...b24Group(0, [0x3f, 1, 0x10, 106, 112, 110, (format << 4) | 4 | rollup, 0, 0, 0])]));
  const rolling = channel(8, 1);
  rolling.push(update(packet(0, b24Statement(0, Buffer.from('\x1c\x48\x40A\rB')))), 0);
  assert.deepEqual(rolling.screen(0)!.marks.map(mark => mark.state.position), [[0, 479], [0, 539]]);
  const vertical = channel(9, 0);
  vertical.push(update(packet(0, b24Statement(0, Buffer.from('AB\rC')))), 0);
  assert.deepEqual(vertical.screen(0)!.marks.map(mark => mark.state.position), [[912, 59], [912, 119], [864, 59]]);
});
