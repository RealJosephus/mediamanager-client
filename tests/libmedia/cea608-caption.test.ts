import assert from 'node:assert/strict';
import test from 'node:test';
import { Cea608Timeline } from '../../packages/libmedia-custom/src/teletext-caption.ts';

const parity = (value: number) => value | ((value.toString(2).split('1').length & 1) << 7);
class Inspect extends Cea608Timeline {
  constructor(channel: number) { super(Uint8Array.of(channel, 1)); }
  at(time: number) { return this.previous(time); }
  receive(time: number, ...pairs: number[][]) {
    return [...this.push({
      generation: 1, format: 'cea608', invalid: false, ended: false,
      packets: [{ time, duration: 0, data: Uint8Array.from(pairs.flat().map(parity)) }],
    }, time)];
  }
}

function ink(runs: Uint32Array) {
  let total = 0, first = -1, last = -1, white = 0, box = 0;
  for (let i = 0; i < runs.length; i += 2) {
    const n = runs[i]!, color = runs[i + 1]!;
    if (color) {
      if (first < 0) first = total;
      last = total + n - 1;
    }
    if (color === 0xffffffff) white += n;
    if (color === 0xff000000) box += n;
    total += n;
  }
  assert.equal(total, 544 * 390);
  return [first % 544, Math.floor(first / 544), last % 544, Math.floor(last / 544), white, box];
}

test('line-21 pop-on memory, repeated controls, channel switching and erase stay independent', () => {
  const cc1 = new Inspect(1), cc2 = new Inspect(2);
  for (const track of [cc1, cc2]) {
    assert.deepEqual(track.receive(100, [20, 32], [17, 64], [65, 66]), []);
    track.receive(200, [20, 47]);
    track.receive(220, [20, 47]);
    track.receive(240, [28, 41], [28, 96], [67, 68]);
  }
  assert.deepEqual(ink(cc1.at(200)!.on), [0, 0, 63, 25, 187, 1477]);
  assert.equal(cc1.at(200), cc1.at(240));
  assert.equal(cc2.at(239), undefined);
  assert.deepEqual(ink(cc2.at(240)!.on), [0, 364, 63, 389, 152, 1512]);
  for (const track of [cc1, cc2]) track.receive(300, [20, 44]);
  assert.equal(cc1.at(300), undefined);
  assert.equal(cc2.at(240), cc2.at(300));
});

test('two-row roll-up shows the last word as it is typed, keeps its old row and drops the displaced row', () => {
  const track = new Inspect(1);
  track.receive(350, [20, 37], [20, 96], [65, 66]);
  track.receive(400, [20, 45], [67, 68]);
  track.receive(450, [20, 45], [69, 70]);
  assert.deepEqual(ink(track.at(350)!.on), [0, 364, 63, 389, 187, 1477]);
  assert.deepEqual(ink(track.at(400)!.on), [0, 338, 63, 389, 339, 2989]);
  assert.deepEqual(ink(track.at(450)!.on), [0, 338, 63, 389, 304, 3024]);
  track.receive(520, [20, 44]);
  assert.equal(track.at(520), undefined);
  track.receive(580, [20, 41], [20, 96], [20, 40], [70, 71]);
  assert.deepEqual(ink(track.at(580)!.on), [16, 364, 79, 389, 148, 1516]);
  assert.deepEqual(ink(track.at(580)!.off!), [16, 364, 79, 389, 0, 1664]);
});

test('field two rejects XDS as captions and presents only its selected channel', () => {
  for (const channel of [0, 5]) assert.throws(() => new Inspect(channel), /channel/);
  const cc3 = new Inspect(3), cc4 = new Inspect(4);
  for (const track of [cc3, cc4]) {
    assert.deepEqual(track.receive(100, [1, 3], [65, 66], [15, 110]), []);
    track.receive(120, [29, 41], [28, 96], [65, 66]);
  }
  assert.equal(cc3.at(120), undefined);
  assert.deepEqual(ink(cc4.at(120)!.on), [0, 364, 63, 389, 187, 1477]);
  cc4.receive(140, [29, 44]);
  assert.equal(cc4.at(140), undefined);
  assert.throws(() => cc4.receive(200, [42]), /Incomplete/);
});
