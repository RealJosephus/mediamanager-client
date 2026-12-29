import assert from 'node:assert/strict';
import { rangeHeaders } from './alternate-headers.ts';
import test from 'node:test';
import { openMatroskaWindows } from '../../packages/libmedia-custom/src/cluster-window.ts';
import { parseMatroskaHeaderIndex } from '../../packages/libmedia-custom/src/matroska-cues.ts';
import { compactFrame, compactWindow, concat, ebmlElement, ebmlUint, indexedMovie } from './ebml.ts';

const cluster = [0x1f, 0x43, 0xb6, 0x75];
const source = { endpoint: 'https://library.example/media', windowParameter: 'extent',
  tracksParameter: 'retain', layoutParameter: 'layout' };

test('a malformed window, fallback or renewed query cannot overwrite a source field', async t => {
  let requests = 0;
  const options = { rangeHeaders, audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
    async fetcher() { requests++; return new Response(null, { status: 403 }); } };
  for (const invalid of [{ windowParameter: '' }, { tracksParameter: 'Extent' }, { layoutParameter: 'retain' },
    { endpoint: source.endpoint + '?%65xtent=signed' }, { fallbackEndpoint: source.endpoint + '?LAYOUT=other' },
    { endpoint: 'https://user@library.example/media' }, { endpoint: source.endpoint + '#private' },
    { windowRedirect: 'https://external.example/stream?secret=value' }, { windowRedirect: 'http://external.example/stream' },
    { windowRedirect: 'https://proxy@external.example/stream' }, { windowRedirect: 'https://external.example/#view' }]) {
    assert.equal(await openMatroskaWindows({ ...options, descriptor: { ...source, ...invalid } }), undefined);
  }
  const descriptor = { ...source, expiresAtMs: Date.now() + 120_000 };
  for (const invalid of [{ endpoint: source.endpoint + '?Retain=secret' }, { layoutParameter: undefined },
    { tracksParameter: 'changed' }, { expiresAtMs: Number.NaN }, { endpoint: source.endpoint + '/new' },
    { endpoint: 'https://another.example/media' }, { windowRedirect: 'https://external.example/stream' }]) {
    await assert.rejects(openMatroskaWindows({ ...options, descriptor,
      renew: async () => ({ ...descriptor, ...invalid }) }), /Window ticket unavailable/);
  }
  assert.equal(requests, 0);
});

test('only scoped window redirects may supply filtered bytes and a withdrawn policy restores ordinary ranges', async t => {
  const file = indexedMovie();
  const edge = 'https://edge.example/mount/stream';
  for (const mode of ['approved', 'other-host', 'other-path', 'ticket-rejected', 'disabled', 'in-place', 'server-tunnel']) {
    const attempts: string[] = [];
    const windows = await openMatroskaWindows({ rangeHeaders, descriptor: { ...source,
      ...mode === 'server-tunnel' && { fallbackEndpoint: 'https://library.example/tunnel' },
      windowRedirect: mode === 'in-place' || mode === 'disabled' ? null : edge },
      audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
      async fetcher(input, init) {
        const url = new URL(String(input)), extent = url.searchParams.get('extent');
        const [lo, hi] = (extent ?? new Headers(init?.headers).get('Range')!.slice(6)).split('-').map(Number) as [number, number];
        const range = 'bytes ' + lo + '-' + Math.min(file.length - 1, hi) + '/' + file.length;
        if (!extent) return new Response(file.slice(lo, hi + 1), { status: 206, headers: { 'Content-Range': range, ETag: '"movie"' } });
        attempts.push(url.pathname);
        if (mode === 'disabled') return new Response(null, { status: 409 });
        const denied = mode === 'ticket-rejected' || mode === 'server-tunnel' && url.pathname === '/media';
        const result = denied ? new Response(null, { status: 403 }) : new Response(compactWindow.slice(), {
          headers: { 'Test-File-Window-Range': range, 'Test-File-Keep-Tracks': '1,3', 'Test-File-Tag': '"movie"',
            'Test-File-Raw-Bytes': String(hi - lo + 1) },
        });
        if (url.pathname === '/tunnel') return result;
        if (mode === 'in-place') {
          assert.equal(init?.redirect, 'error');
          return result;
        }
        const location = mode === 'other-host' ? 'https://other.example/mount/stream' : mode === 'other-path' ? edge + '/extra' : edge;
        return Object.defineProperties(result, { redirected: { value: true }, url: { value: location + '?ticket=grant' } });
      } });
    assert.ok(windows);
    const io = windows.createLoader(class {}), output = new Uint8Array(64);
    await io.seek(70000n);
    assert.equal(await io.read(output), output.length, mode);
    const accepts = mode === 'approved' || mode === 'in-place' || mode === 'server-tunnel';
    if (mode === 'server-tunnel') assert.deepEqual(attempts, ['/media', '/tunnel']);
    assert.deepEqual(output, accepts ? new Uint8Array(64) : file.slice(70000, 70064), mode);
    assert.equal(windows.stats().strippedTracks, Number(accepts), mode);
    if (mode === 'disabled') assert.ok(windows.stats().fallbackReason);
    await io.stop();
  }
});

test('a trailing SeekHead target never downloads an evicted video Cluster again', async t => {
  const tracks = ebmlElement([0x16, 0x54, 0xae, 0x6b], concat(...[1, 2, 2].map((type, i) =>
    ebmlElement([0xae], concat(ebmlElement([0xd7], ebmlUint(i + 1)), ebmlElement([0x83], ebmlUint(type)))))));
  const cueId = [0x1c, 0x53, 0xbb, 0x6b];
  const seek = (offset: number) => ebmlElement([0x11, 0x4d, 0x9b, 0x74], ebmlElement([0x4d, 0xbb], concat(
    ebmlElement([0x53, 0xab], Uint8Array.from(cueId)),
    ebmlElement([0x53, 0xac], Uint8Array.of(offset >>> 24, offset >>> 16, offset >>> 8, offset)))));
  const first = ebmlElement(cluster, concat(compactFrame, ebmlElement([0xec], new Uint8Array(120000))));
  const other = ebmlElement(cluster, compactFrame);
  const media = concat(first, other, other, other, other);
  const start = tracks.length + seek(0).length;
  const cues = ebmlElement(cueId, ebmlElement([0xbb], concat(ebmlElement([0xb3], ebmlUint(0)),
    ebmlElement([0xb7], concat(ebmlElement([0xf7], ebmlUint(1)), ebmlElement([0xf1], ebmlUint(start)))))));
  const file = concat(ebmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array()), ebmlElement([0x18, 0x53, 0x80, 0x67],
    concat(seek(start + media.length), tracks, media, cues)));
  const starts: number[] = [];
  const signed = source.endpoint + '?name=A%20B&sig=~a%2fb&tag=1&tag=2';
  const requests: string[] = [];
  const windows = await openMatroskaWindows({ rangeHeaders, descriptor: { ...source, endpoint: signed },
    audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
    async fetcher(input, init) {
      requests.push(String(input));
      const url = new URL(String(input)), extent = url.searchParams.get('extent');
      const [lo, hi] = (extent ?? new Headers(init?.headers).get('Range')!.slice(6)).split('-').map(Number) as [number, number];
      const range = 'bytes ' + lo + '-' + Math.min(file.length - 1, hi) + '/' + file.length;
      if (!extent) return new Response(file.slice(lo, hi + 1), { status: 206, headers: { 'Content-Range': range } });
      starts.push(lo);
      return new Response(compactWindow.slice(), { headers: { 'Test-File-Window-Range': range, 'Test-File-Keep-Tracks': '1,3',
        'Test-File-Raw-Bytes': String(hi - lo + 1), ...url.searchParams.has('layout') && { 'Test-File-Window-Layout': 'sparse' } } });
    } });
  assert.ok(windows);
  const io = windows.createLoader(class {});
  const bytes = new Uint8Array(file.length);
  let total = 0;
  while (total < bytes.length) {
    const count = await io.read(bytes.subarray(total));
    assert.ok(count > 0);
    total += count;
  }
  assert.deepEqual(bytes.slice(-cues.length), cues);
  assert.equal(await io.seek(BigInt(file.length - cues.length)), 0);
  assert.equal(await io.read(bytes), cues.length);
  assert.deepEqual(bytes.slice(0, cues.length), cues);
  assert.deepEqual(starts, parseMatroskaHeaderIndex(file)!.clusterOffsets);
  assert.equal(starts.length, 5);
  assert.ok(requests.every(address => address === signed || address.startsWith(signed + '&extent=')));
  await io.stop();
});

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
    const windows = await openMatroskaWindows({ rangeHeaders, descriptor: source, audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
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
        return new Response(encoded.slice(), { headers: { 'Test-File-Window-Range': range, 'Test-File-Keep-Tracks': '1,3',
          'Test-File-Raw-Bytes': String(hi - lo + 1), ...lo !== first && { 'Test-File-Window-Layout': 'sparse' } } });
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
