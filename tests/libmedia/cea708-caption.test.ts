import assert from 'node:assert/strict';
import test from 'node:test';
import { captionColor, Cea708Timeline, positionLine, windowBounds } from '../../packages/libmedia-custom/src/cea708-caption.ts';
import { Cea708Service } from '../../packages/libmedia-custom/src/cea708-service.ts';
import { visibleFraction, type CaptionWindow } from '../../packages/libmedia-custom/src/cea708-window.ts';

const define = (id = 0, visible = true, style = 1, columns = 8, rows = 2, priority = 0) =>
  [0x98 + id, (visible ? 56 : 24) + priority, 0x80 | 99, 50, 0x70 | (rows - 1), columns - 1, 8 * style + 1];
const text = (value: string) => [...value].map(c => c.charCodeAt(0));
const line = (window: CaptionWindow, n = 0) => positionLine(window, n).map(({ glyph }) => glyph.character).join('');
class Inspect extends Cea708Timeline {
  constructor(wide = true, language?: string) { super(Uint8Array.of(9, Number(wide)), language); }
  at(time: number) { return this.previous(time)?.windows; }
  receive(time: number, ...data: (number | number[])[]) {
    return [...this.push({
      generation: 1, format: 'cea708', invalid: false, ended: false,
      packets: [{ time, duration: 0, data: Uint8Array.from(data.flat()) }],
    }, time)];
  }
}

test('redefining a hidden window keeps its text and pen unless it was explicitly cleared', () => {
  const track = new Inspect();
  track.receive(50, define(), text('AB'), 0x8a, 1);
  track.receive(150, define(), text('CD'));
  assert.equal(line(track.at(150)![0]!), 'ABCD');
  track.receive(200, 0x88, 1, define(), text('EF'));
  assert.equal(line(track.at(200)![0]!), 'EF');
  track.receive(250, 0x8c, 1, define(), text('G'));
  assert.equal(line(track.at(250)![0]!), 'G');
});

test('caption windows remain independent across priority changes, overwrites, masks and deletion', () => {
  const track = new Inspect();
  assert.deepEqual(track.receive(100, define(0, false), text('First')), []);
  track.receive(200, define(1, true, 1, 8, 2, 4), text('Back'), 0x89, 1);
  assert.deepEqual(track.at(200)!.map(window => [window.id, line(window)]), [[1, 'Back'], [0, 'First']]);
  track.receive(300, 128, 0x92, 0, 3, text('e'), 8, text('ST'), 0x8b, 2);
  assert.equal(line(track.at(300)![0]!), 'FirST');
  assert.equal(line(track.at(200)![1]!), 'First');
  track.receive(400, 0x88, 1, 0x89, 2, 0x81, 13, text('Next'));
  assert.equal(line(track.at(400)![0]!, 1), 'Next');
  assert.equal(line(track.at(400)![1]!), '');
  track.receive(500, 0x8c, 3, text('Lost'));
  assert.equal(track.at(500), undefined);
});

test('directional word wrapping and scrolling retain pen styles and explicit transparent spaces', () => {
  const track = new Inspect();
  track.receive(50, define(0, true, 4, 6), 0x91, 48, 192, 0, text('AA BB'), 0x91, 15, 128, 3, text('CC'));
  const word = track.at(50)![0]!;
  assert.equal(line(word), 'AA');
  assert.equal(line(word, 1), 'BBCC');
  assert.deepEqual(positionLine(word, 1).map(item => item.glyph.pen.foreground), [48, 48, 15, 15]);
  track.receive(100, 13, 16, 32, text('Z'));
  assert.equal(line(track.at(100)![0]!), 'BBCC');
  assert.equal(line(track.at(100)![0]!, 1), '\u200bZ');
  track.receive(150, 14, text('END'));
  assert.equal(line(track.at(150)![0]!, 1), 'END');
  track.receive(200, 12, 0x97, 0, 0, 0x1c, 0, text('RTL'));
  const reverse = track.at(200)![0]!;
  assert.deepEqual(reverse.cells.slice(3, 6).map(glyph => glyph?.character), ['L', 'T', 'R']);
  track.receive(250, 12, 0x97, 0, 0, 0x24, 0, text('AB'), 13, text('C'));
  const vertical = track.at(250)![0]!;
  assert.deepEqual([0, 6, 1].map(index => vertical.cells[index]?.character), ['A', 'B', 'C']);
});

test('service delays are media-timed, can be cancelled, and never interpret payload bytes as commands', () => {
  const track = new Inspect();
  assert.deepEqual(track.receive(50, define(), text('A'), 0x8d, 15, text('B'), 0x8d, 5, 0x8a, 1), [50, 1550, 2050]);
  assert.equal(line(track.at(1549)![0]!), 'A');
  assert.equal(line(track.at(1550)![0]!), 'AB');
  assert.equal(track.at(2050), undefined);
  track.receive(100, 0x91, 0x8e, 0x8f, 0, 0x89, 1, text('C'));
  assert.equal(line(track.at(300)![0]!), 'A');
  assert.deepEqual(track.receive(500, 0x8e), [50, 500, 1000]);
  assert.equal(line(track.at(500)![0]!), 'AB');
  assert.equal(line(track.at(1000)![0]!), 'ABC');
  assert.equal(track.at(1000)![0]!.cells[2]!.pen.foreground, 0x8e);
  track.receive(1200, 0x8d, 15, text('D'));
  track.receive(1250, 0x8f);
  assert.equal(track.at(1250), undefined);
  assert.equal(track.at(2700), undefined);
});

test('the C0/C2/C3 lengths, partial command carry, P16, G0 through G3 and reset all preserve alignment', () => {
  const track = new Inspect();
  assert.deepEqual(track.receive(0, define().slice(0, 5)), []);
  track.receive(1, define().slice(5), 17, 0x8f, 16, 24, 0x8f, 0x8f, 0x8f,
    16, 128, 143, 143, 143, 143, 16, 144, 3, 143, 143, 143,
    127, 0xf1, 16, 37, 16, 160, 24, 0x65, 0xe5);
  assert.equal(line(track.at(1)![0]!), '\u266a\u00f1\u2026\u33c4\u65e5');
  const korean = new Inspect(true, 'kor');
  korean.receive(0, define(), 24, 0xb0, 0xa1, 24, 0, 65);
  assert.equal(line(korean.at(0)![0]!), '\uac00A');
  const service = new Cea708Service(true);
  let count = 0;
  service.receive(Uint8Array.of(16, 144, 63), 0, () => { count++; });
  service.receive(Uint8Array.of(143), 10, () => { count++; });
  assert.equal(count, 1);
});

test('screen anchors, clipping and fill, border and pen styles respect the service aspect ratio', () => {
  for (const wide of [true, false]) {
    const track = new Inspect(wide);
    track.receive(0, [0x98, 56, 74, wide ? 209 : 159, 0x80, 63, 54], 0x90, 0x69, 0xdb, 0x91, 48, 0x8f, 3,
      0x97, 0xc0, 0x43, 0xce, 0, text('AB'));
    const window = track.at(0)![0]!;
    assert.equal(window.columns, wide ? 42 : 32);
    assert.deepEqual(windowBounds(window, wide), { width: wide ? 1024 : 768, height: 38, left: wide ? 128 : 96, top: 610 });
    assert.equal(window.style.border, 5);
    assert.deepEqual(positionLine(window, 0).map(item => item.at), wide ? [20, 21] : [15, 16]);
    assert.deepEqual(window.cells[0]!.pen, { size: 1, offset: 2, textTag: 6, font: 3, edge: 3, underline: true,
      italic: true, foreground: 48, background: 143, edgeColor: 3 });
  }
  assert.equal(captionColor(48, 0), 'rgba(255,0,0,1)');
  assert.equal(captionColor(143, 0), 'rgba(0,255,255,0.5)');
  assert.equal(captionColor(127, 1), 'transparent');
  assert.equal(captionColor(192, 0), 'transparent');
});

test('fades and wipes have reversible media-clock phase without adding artificial caption packets', () => {
  for (const effect of [1, 2]) {
    const track = new Inspect();
    assert.deepEqual(track.receive(100, define(0, false), 0x97, 0, 0, 12, 32 + effect, text('Go'), 0x89, 1), [100]);
    const window = track.at(100)![0]!;
    assert.equal(visibleFraction(window, 99), 0);
    assert.equal(visibleFraction(window, 600), 0.5);
    assert.equal(visibleFraction(window, 1100), 1);
    track.receive(600, 0x8a, 1);
    const hidden = track.at(600)![0]!;
    assert.equal(visibleFraction(hidden, 600), 0.5);
    assert.equal(visibleFraction(hidden, 850), 0.25);
    assert.equal(visibleFraction(hidden, 1100), 0);
  }
  assert.throws(() => new Cea708Timeline(Uint8Array.of(0, 1)));
  assert.throws(() => new Cea708Timeline(Uint8Array.of(64, 0)));
});
