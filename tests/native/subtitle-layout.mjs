// Feed exactly the same timestamped alpha spans to native C and to the packaged
// WebAssembly. The expected translations also check that the ABI is not inverted.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { layoutWasmBase64 } from '../../packages/subtitle-layout/layout-wasm.ts';

const module = new WebAssembly.Module(Buffer.from(layoutWasmBase64, 'base64'));
assert.deepEqual(WebAssembly.Module.imports(module), []);
const instance = new WebAssembly.Instance(module).exports;
const nativeInputs = [];
const wasmResults = [];
const [anchor, lock, vertical, dialogue, history] = [1, 2, 4, 8, 16];
const [auto, original, split, bar] = [0, 1, 2, 3];
const hd = [1920, 1080, 0, 0, 1920, 1080];
const still = [0, 0, 0, 0, 0];
const blocked = [1, 0, 0, 0, 0];

function cue(rectangles, flags = dialogue, id = 1, reserve = 0, margin = 0) {
  return [rectangles, id, flags, margin, reserve];
}

function frame(label, pair, expected, { reset = true, time = 0, mode = auto, viewport = hd, gap = 0 } = {}) {
  const view = [...viewport, time, mode, gap];
  const native = [Number(reset), ...view];
  if (reset) instance.reset();
  instance.begin(...view);
  pair.forEach(([rects, ...options], slot) => {
    const data = rects.flat();
    new Int32Array(instance.memory.buffer, instance.rects(slot), data.length).set(data);
    instance.track(slot, rects.length, ...options);
    native.push(rects.length, ...options, ...data);
  });
  const result = [instance.solve(), instance.offset(0, 0), instance.offset(0, 1),
    instance.offset(1, 0), instance.offset(1, 1)];
  assert.deepEqual(result, expected, label);
  nativeInputs.push(native.join(' '));
  wasmResults.push(result);
}

const line = [[400, 958, 1520, 1010]];
const row = cue(line);
const empty = cue([]);
const short = cue(line, dialogue, 1, 104);
const long = cue([[400, 906, 1520, 1010]], dialogue, 2, 104);
const second = cue(line, dialogue, 3);
const reserved = [0, 0, 0, 0, -118];
const next = time => ({ time, reset: false });
frame('first line', [short, empty], still);
frame('reserve upcoming two lines', [short, row], reserved, next(600));
frame('pause and redraw', [short, row], reserved, next(600));
frame('no stale primary', [empty, row], reserved, next(2200));
frame('primary grows', [long, row], reserved, next(2400));
frame('secondary changes', [long, second], reserved, next(3100));
frame('primary ends', [empty, second], reserved, next(4600));
frame('both end', [empty, empty], still, next(5300));
frame('last frame of a short gap', [empty, empty], still, next(5649));
frame('release after 350ms', [empty, second], still, next(5650));
const prior = cue(line, dialogue | history, 1, 104);
frame('seek into the primary gap', [prior, row], reserved, { time: 2300 });
frame('redraw cannot replay expired captions', [empty, row], reserved, next(2300));
frame('gap seek reaches the same two-line layout', [long, row], reserved, next(2400));
frame('prior cue elsewhere', [cue([[10, 958, 50, 1010]], dialogue | history), row], still);
frame('no active cue to reserve', [prior, prior], still);
frame('no automatic history for authored signs', [prior, cue(line, anchor)], still);
frame('simultaneous graphics', [row, row], [0, 0, 0, 0, -66]);
frame('backwards seek', [empty, row], still, next(-10));
frame('anchored sign', [row, cue(line, anchor)], [0, 0, 66, 0, 0]);
frame('manual lock wins', [cue(line, anchor), cue(line, lock)], [0, 0, 66, 0, 0]);
frame('locked pair', [cue(line, lock), cue(line, lock)], blocked);
frame('preserve authored overlap', [row, row], blocked, { mode: original });
frame('split', [row, row], [0, 0, 56, 0, -944], { mode: split });
frame('bar', [row, row], [0, 0, 29, 0, -106], { mode: bar });
frame('manual margins', [cue(line, lock, 1, 0, 10), row], [0, 0, -108, 0, 0]);
frame('oversized manual margin clips to safe area', [cue(line, lock, 1, 0, 90), empty],
  [0, 0, -938, 0, 0], { viewport: [1920, 1080, 20, 20, 1900, 1060] });
const sign = cue([[0, 0, 1920, 5], [0, 5, 5, 1075], [1915, 5, 1920, 1075], [0, 1075, 1920, 1080]], anchor);
frame('transparent interior of a full-screen sign', [sign, row], still);
frame('full coverage has no solution', [cue([[0, 0, 1920, 1080]]), row], blocked);
const column = cue([[180, 0, 200, 300]], vertical);
frame('vertical writing', [column, column], [0, 0, 0, -23, 0],
  { viewport: [200, 300, 0, 0, 200, 300] });
const narrow = cue([[180, 0, 200, 300]], dialogue);
const portrait = [200, 300, 0, 0, 200, 300];
frame('horizontal translation alongside vertical text', [column, narrow], [0, 0, 0, -23, 0], { viewport: portrait });
frame('long survivor keeps its axis across idle draws', [empty, narrow], [0, 0, 0, -23, 0],
  { ...next(5500), viewport: portrait });
frame('no clipping when a column exceeds safe margins', [column, empty], blocked,
  { viewport: [200, 300, 0, 10, 200, 290] });
frame('displaced subtitle', [row, row], [0, 0, 0, 0, -66]);
frame('surviving line stays above the absent primary', [empty, row], [0, 0, 0, 0, -66], next(7200));
frame('secondary clears while the primary remains', [row, empty], still, next(7500));
frame('a new phrase after a long unilateral gap does not inherit stale displacement',
  [row, cue([[0, 958, 100, 1010]], dialogue, 4)], still, next(11200));
frame('touching edges have no overlap', [row, cue([[0, 0, 1920, 958]])], still);
frame('two half screens can share an exact edge', [cue([[0, 540, 1920, 1080]]), cue([[0, 540, 1920, 1080]])],
  [0, 0, 0, 0, -540]);
frame('dimension change discards previous placement', [empty, row], still,
  { ...next(10), viewport: [1600, 1200, 0, 0, 1600, 1200] });
const run = spawnSync(process.argv[2], [], { input: nativeInputs.join('\n') + '\n', encoding: 'utf8' });
assert.equal(run.status, 0, run.stderr || run.error?.message);
assert.deepEqual(run.stdout.trim().split('\n').map(line => line.split(' ').map(Number)), wasmResults);
console.log('Native and WebAssembly layout frames verified', wasmResults.length);
