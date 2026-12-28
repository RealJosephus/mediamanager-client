import assert from 'node:assert/strict';
import test from 'node:test';
import { TeletextTimeline } from '../../packages/libmedia-custom/src/teletext-caption.ts';
import { teletextLine, teletextPacket, teletextText } from '../subtitles/transport-fixture.mjs';

const page = 0x888;
const header = (page = 0x888) => teletextLine(page, 0);
const selector = Uint8Array.of(16, 0x88);
class Inspect extends TeletextTimeline {
  screen(time: number) { return this.previous(time); }
  receive(time: number, ...lines: number[][]) {
    return [...this.push({
      generation: 1, format: 'teletext', invalid: false, ended: false,
      packets: [{ time, duration: 0, data: teletextPacket(...lines) }],
    }, time)];
  }
}
function colors(runs: Uint32Array) {
  const values = new Map<number, number>();
  for (let i = 0; i < runs.length; i += 2) {
    const color = runs[i + 1]!;
    values.set(color, (values.get(color) ?? 0) + runs[i]!);
  }
  assert.equal([...values.values()].reduce((a, b) => a + b), 480 * 250);
  return values;
}

test('invalid selectors, index services and damaged framing never create a display', () => {
  for (const bad of [[], [16], [9, 0], [16, 0xaf], [16, 0x90, 0]]) {
    assert.throws(() => new Inspect(Uint8Array.from(bad)), /Teletext/);
  }
  const track = new Inspect(selector);
  const damaged = header();
  damaged[3] = 0;
  assert.deepEqual(track.receive(100, damaged, teletextText(page, 21, 1, 'ONE')), []);
  assert.deepEqual(track.receive(200, header(), [3, 44, 0xe7, 0xe4, 0xff]), []);
  assert.deepEqual(track.receive(300, header(0x889), teletextText(0x889, 21, 1, 'OTHER')), []);
});

test('one magazine can change pages in a PES without losing the completed subtitle', () => {
  const a = new Inspect(selector, 'eng'), b = new Inspect(Uint8Array.of(40, 0x89), 'fra');
  const data = [header(), teletextText(page, 22, 1, 'RED'), header(0x889), teletextText(0x889, 22, 6, 'CIEL')];
  for (const track of [a, b]) assert.deepEqual(track.receive(100, ...data), [100]);
  const red = colors(a.screen(100)!.on), cyan = colors(b.screen(100)!.on);
  assert.equal(red.get(0xff0000ff), 103);
  assert.equal(red.get(0x80000000), 497);
  assert.equal(red.get(0), 119400);
  assert.ok(cyan.get(0xffffff00)! > 100 && !cyan.has(0xff0000ff));
  for (const track of [a, b]) track.receive(300, header(0x889));
  assert.equal(b.screen(300), undefined);
  assert.deepEqual(colors(a.screen(300)!.on), red);
  assert.deepEqual(a.receive(500, header(), teletextText(page, 22, 1, 'RED')), [100]);
  assert.deepEqual(a.receive(800, header()), [100, 800]);
  assert.equal(a.screen(800), undefined);
  assert.deepEqual(colors(a.screen(799)!.on), red);
});

test('odd parity, Hamming correction, flashed double-height cells and regular enhancement lines', () => {
  const track = new Inspect(selector);
  const corrected = header();
  corrected[6] = corrected[6]! ^ 1;
  const text = teletextText(page, 21, 1, 'RED', [8, 13]);
  text[0] = 2;
  assert.deepEqual(track.receive(100, corrected, text), [100]);
  const picture = track.screen(100)!;
  assert.equal(colors(picture.on).get(0xff0000ff), 206);
  const off = colors(picture.off!);
  assert.equal(off.get(0x80000000), 1680);
  assert.equal(off.has(0xff0000ff), false);
  const damaged = teletextText(page, 21, 2, 'BAD');
  damaged[13] = damaged[13]! ^ 1;
  assert.deepEqual(track.receive(300, header(), damaged), [100, 300]);
  assert.equal(track.screen(300), undefined);
});

test('the national option and language group select different broadcast alphabets', () => {
  const image = (language: string, option: number) => {
    const track = new Inspect(selector, language);
    track.receive(0, teletextLine(page, 0, [], option), teletextText(page, 10, 7, '#@[ABC]'));
    return track.screen(0)!.on;
  };
  assert.notDeepEqual(image('eng', 0), image('deu', 1));
  assert.notDeepEqual(image('fra', 4), image('rus', 4));
});
