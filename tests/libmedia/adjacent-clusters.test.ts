import assert from 'node:assert/strict';
import test from 'node:test';
import { openMatroskaWindows } from '../../packages/libmedia-custom/src/cluster-window.ts';
import { parseMatroskaHeaderIndex } from '../../packages/libmedia-custom/src/matroska-cues.ts';
import { compactFrame, compactWindow, concat, ebmlElement, ebmlUint, indexedMovie } from './ebml.ts';

const cluster = [0x1f, 0x43, 0xb6, 0x75];
const source = { endpoint: 'https://library.example/media', windowParameter: 'extent',
  tracksParameter: 'retain', layoutParameter: 'layout' };

test('only verified Cluster boundaries advance sparse stripping beyond the cue index', async t => {
  for (const prefix of [8000, 90000]) for (const damaged of [false, true]) {
    const time = ebmlElement([0xe7], ebmlUint(125));
    const sound = ebmlElement([0xa3], Uint8Array.of(0x83, 0, 1, 0x80, 55));
    const removed = ebmlElement([0xa3], concat(Uint8Array.of(0x82, 0, 0, 0x80), new Uint8Array(80000).fill(41)));
    // A Cluster-like byte sequence inside a packet is never a sibling.
    removed.set(compactWindow, 500);
    const sibling = ebmlElement(cluster, concat(time, removed, sound));
    const tail = ebmlElement(cluster, concat(time, removed));
    const file = indexedMovie(concat(compactFrame, ebmlElement([0xec], new Uint8Array(prefix))), sibling, tail);
    const first = parseMatroskaHeaderIndex(file)!.firstCluster!;
    const second = file.length - sibling.length - tail.length, third = file.length - tail.length;
    assert.deepEqual(parseMatroskaHeaderIndex(file)!.clusterOffsets, [first, second, third]);
    const starts: number[] = [];
    const windows = await openMatroskaWindows({ descriptor: source, audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
      async fetcher(input, init) {
        const url = new URL(String(input)), extent = url.searchParams.get('extent');
        const [lo, hi] = (extent ?? new Headers(init?.headers).get('Range')!.slice(6)).split('-').map(Number) as [number, number];
        const range = 'bytes ' + lo + '-' + Math.min(file.length - 1, hi) + '/' + file.length;
        if (!extent) return new Response(file.slice(lo, hi + 1), { status: 206, headers: { 'Content-Range': range } });
        starts.push(lo);
        assert.equal(url.searchParams.get('layout'), lo === first ? null : 'sparse');
        const length = removed.length - Number(damaged);
        const gap = Uint8Array.of(0xec, 0x84, 0, length >>> 16, length >>> 8, length);
        const encoded = lo === first ? compactWindow : concat(Uint8Array.of(...cluster, 0xff), time, gap,
          lo === second ? sound : new Uint8Array());
        return new Response(encoded.slice(), { headers: { 'X-Stream-Window-Range': range, 'X-Stream-Keep-Tracks': '1,3',
          'X-Stream-Raw-Bytes': String(hi - lo + 1), ...lo !== first && { 'X-Stream-Window-Layout': 'sparse' } } });
      } });
    assert.ok(windows);
    const readers = [windows.createLoader(class {}), windows.createLoader(class {})];
    async function read(io: typeof readers[number]) {
      const buffer = new Uint8Array(file.length);
      let total = 0;
      while (total < buffer.length) {
        const count = await io.read(buffer.subarray(total));
        assert.ok(count > 0);
        total += count;
      }
      await io.stop();
      return buffer;
    }
    const [picture, companion] = await Promise.all(readers.map(read));
    assert.deepEqual(picture, companion);
    assert.deepEqual(starts, damaged ? [first, second] : [first, second, third]);
    if (damaged) assert.deepEqual(picture!.slice(second), file.slice(second));
    else {
      assert.deepEqual(picture!.slice(third - sound.length, third), sound);
      assert.ok(picture!.slice(second + 200, second + 1000).every(value => value === 0));
      assert.ok(picture!.slice(third + 200).every(value => value === 0));
    }
  }
});
