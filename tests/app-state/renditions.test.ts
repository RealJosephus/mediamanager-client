import assert from 'node:assert/strict';
import test from 'node:test';
import { createRenditions, nativeRenditions, qualityMenu, resumeRendition, selectedRendition,
  separateVideoRenditions, retainVideoQuality } from '../../packages/app-state/src/renditions.ts';

const list = [
  { width: 1280, height: 720, bandwidth: 4e6, codec: 'avc1.42e01e,mp4a.40.2', frameRate: 59.94 },
  { width: 1920, height: 1080, bandwidth: 9e6 },
  { width: 640, height: 360, bandwidth: 900000 },
];
test('split video changes serialize, retain the confirmed quality and leave source options distinct', async () => {
  const life = new AbortController(), gate = Promise.withResolvers<void>();
  const separateVideo = ['high', 'low'].map(qualityId => ({ qualityId, url: 'https://cdn.example/' + qualityId, extension: 'mp4' }));
  const qualities = ['high', 'low', 'other'].map(id => ({ id, label: id, original: false, deliveryKind: 'preencoded' as const }));
  const stream = { separateVideo, qualities, selectedQualityId: 'high' };
  const calls: string[] = [];
  const controls = separateVideoRenditions(stream, async video => {
    calls.push(video.url);
    if (video.qualityId === 'high') throw Error('Decoder rejected video');
    await gate.promise;
  }, life.signal)!;
  const first = controls.select('low'), back = controls.select('high');
  await Promise.resolve();
  assert.equal(controls.selected(), 'high');
  assert.deepEqual(calls, ['https://cdn.example/low']);
  gate.resolve();
  await first;
  await assert.rejects(back, /rejected video/);
  assert.deepEqual(calls, ['https://cdn.example/low', 'https://cdn.example/high']);
  assert.equal(controls.current().id, 'low');
  const menu = qualityMenu(qualities, 'high', controls);
  assert.equal(menu.selected, 'local:low');
  assert.deepEqual(menu.options.map(item => item.id), ['source:other', 'local:high', 'local:low']);
  assert.equal(retainVideoQuality(stream, controls.selected()).selectedQualityId, 'low');
  assert.equal(selectedRendition(controls), undefined);
  assert.equal(resumeRendition(controls, undefined, 'high'), undefined);
  assert.equal(stream.selectedQualityId, 'high');
  await assert.rejects(controls.select('other'), /Unknown/);
  life.abort();
  await assert.rejects(controls.select('high'), /stopped/);
});

const slow = { bufferedSeconds: 1, bitsPerSecond: 1400000, stalled: false };
const fast = { bufferedSeconds: 8, bitsPerSecond: 24000000, stalled: false };

test('reopening a manifest retains ABR or matches a unique representation independent of playlist order', async () => {
  const open = (items: Parameters<typeof createRenditions>[0]) =>
    createRenditions(items, 0, async () => {}, new AbortController().signal)!.controls;
  const previous = open(list), renewed = open(list.toReversed());
  const automatic = selectedRendition(previous);
  assert.equal(resumeRendition(renewed, automatic, 'low')?.id, 'abr');
  await previous.select('variant:0');
  const saved = selectedRendition(previous);
  assert.equal(resumeRendition(renewed, saved, 'low')?.id, 'variant:2');
  assert.equal(resumeRendition(renewed, undefined, 'low')?.id, 'variant:0');
  assert.equal(resumeRendition(open(list.slice(1)), saved), undefined);
  assert.equal(resumeRendition(open([...list, list[0]!]), saved), undefined);
  for (const change of [{ width: 1440 }, { height: 900 }, { bandwidth: 3e6 }, { codec: 'hevc' }, { frameRate: 30 }, { hdr: 'PQ' }]) {
    const changed = open([{ ...list[0], ...change }, ...list.slice(1)]);
    assert.equal(resumeRendition(changed, saved), undefined);
    assert.equal(resumeRendition(changed, saved, 'low')?.height, 360);
  }
});

test('native switches bind to the current player revision and keep source choices separate', async () => {
  const manifest = { ...fast, variants: list.map((item, index) => ({ ...item, id: 21 + index })), selectedIndex: 1 };
  const calls: number[][] = [];
  const { controls } = nativeRenditions(manifest, 89, new AbortController().signal, async (revision, id) => {
    calls.push([revision, id]);
    return { ...manifest, selectedIndex: 2 };
  })!;
  const source = [{ id: 'variant:2', label: '', original: true }, { id: 'budget', label: '720p', original: false }];
  const menu = qualityMenu(source, 'budget', controls);
  assert.equal(menu.selected, 'local:abr');
  assert.deepEqual(menu.options.map(item => item.id), ['source:variant:2', 'local:abr', 'local:variant:0', 'local:variant:1', 'local:variant:2']);
  await controls.select('variant:2');
  assert.equal(qualityMenu(source, 'budget', controls).selected, 'local:variant:2');
  await assert.rejects(controls.select('variant:0'), /switch failed/);
  assert.deepEqual(calls, [[89, 23], [89, 21]]);
  assert.equal(controls.current().height, 360);
});

test('ABR uses buffer pressure, measured throughput and recovery hysteresis in manifest index order', async () => {
  const calls: number[] = [];
  const { controls, sample } = createRenditions(list, 1, async index => { calls.push(index); }, new AbortController().signal)!;
  assert.equal(controls.selected(), 'abr');
  assert.equal(controls.options[1]?.label, '720p60 · 4 Mbps · avc1.42e01e');
  await sample({ ...slow, bufferedSeconds: 9, bitsPerSecond: 0 });
  await sample(slow);
  assert.deepEqual(calls, []);
  await sample(slow);
  assert.equal(controls.current().height, 360);
  for (let i = 0; i < 4; i++) await sample(fast);
  assert.deepEqual(calls, [2]);
  await sample(fast);
  assert.deepEqual(calls, [2, 0]);
  await controls.select('variant:1');
  await sample({ ...slow, stalled: true });
  assert.equal(controls.current().height, 1080);
  await controls.select('abr');
  await sample({ ...slow, stalled: true });
  assert.deepEqual(calls, [2, 0, 1, 2]);
  assert.equal(controls.selected(), 'abr');
});

test('a manual lock replaces pending buffered frames even for the current adaptive selection', async () => {
  const calls: [number, string][] = [];
  const { controls, sample } = createRenditions(list, 0, async (index, mode) => {
    calls.push([index, mode]);
  }, new AbortController().signal)!;
  await sample({ ...slow, stalled: true });
  await controls.select('variant:2');
  await controls.select('variant:2');
  assert.deepEqual(calls, [[2, 'automatic'], [2, 'manual']]);
});

test('a later lock wins over a pending switch and failed or aborted requests retain the confirmed variant', async () => {
  const signal = new AbortController(), gate = Promise.withResolvers<void>();
  const calls: number[] = [];
  const { controls, sample } = createRenditions(list, 0, async index => {
    calls.push(index);
    if (index === 0) throw new Error('playlist unavailable');
    await gate.promise;
  }, signal.signal)!;
  const automatic = sample({ ...slow, stalled: true });
  await Promise.resolve();
  const manual = controls.select('variant:1');
  assert.deepEqual(calls, [2]);
  gate.resolve();
  await Promise.all([automatic, manual]);
  assert.deepEqual(calls, [2, 1]);
  await assert.rejects(controls.select('variant:0'), /playlist unavailable/);
  await assert.rejects(controls.select('variant:50'), /Unknown/);
  assert.equal(controls.selected(), 'variant:1');
  signal.abort();
  await assert.rejects(controls.select('abr'), { name: 'AbortError' });
  assert.equal(controls.current().height, 1080);
});

test('single representations have no switch and indistinguishable manifest labels stay addressable', () => {
  const signal = new AbortController().signal;
  assert.equal(createRenditions([list[0]!], 0, async () => {}, signal), undefined);
  const { controls } = createRenditions([{ height: 480 }, { height: 480 }], 1, async () => {}, signal)!;
  assert.equal(controls.selected(), 'variant:1');
  assert.deepEqual(controls.options.map(choice => choice.label), ['480p · #1', '480p · #2']);
});
