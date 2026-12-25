import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createMemoryBackend, createScopedStorage } from '../../packages/plugin-sdk/src/index.ts';
import { portablePlugin } from '../../tools/portable-plugin.mjs';

// The desktop policy produced this JSON with the real executable. Keep the
// server alive until both media resources have yielded a full decoded frame.
const [manifest, page, output] = process.argv.slice(2);
const program = await portablePlugin(manifest);
const provider = await import('data:text/javascript;base64,' + Buffer.from(program.code).toString('base64'));
const storage = createScopedStorage(createMemoryBackend(), program.manifest.id, 'desktop');
const address = new URL('/', page).href;
const source = JSON.parse(await readFile(output, 'utf8'));
const session = await provider.connectSource({ address, page }, { address, storage, async extractMedia(input) {
  assert.equal(input, page);
  return source;
} });
try {
  const movie = (await session.browseMovies('', 0)).entries[0];
  const detail = await session.details(movie.id);
  const options = { mediaSourceId: detail.versionId };
  const high = await session.prepare(movie.id, 0, [], true, options);
  assert.deepEqual(high.qualities.map(item => item.height), [360, 180]);
  assert.equal(high.selectedQualityId, high.qualities[0].id);
  assert.equal(high.externalSubtitles.length, 1);
  assert.match(await (await fetch(high.externalSubtitles[0].url)).text(), /The tide/);
  function frame(stream, width, height) {
    assert.equal(stream.url, new URL(height + '.mp4', page).href);
    const bytes = execFileSync('ffmpeg', ['-v', 'error', '-i', stream.url, '-frames:v', '1',
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
    assert.equal(bytes.byteLength, width * height * 3);
    assert.ok(bytes.some(value => value > 150));
  }
  frame(high, 640, 360);
  await session.update(high.id, 'start', 0, false);
  await session.update(high.id, 'stop', 0.25, true);
  const low = await session.selectQuality(high.qualities[1].id, 250, { itemId: movie.id, supported: [], useDecoder: true, options });
  assert.equal(low.selectedQualityId, high.qualities[1].id);
  frame(low, 320, 180);
  await session.update(low.id, 'stop', 0.25, true);
  assert.equal((await session.details(movie.id)).position, 0.25);
} finally { await session.signOut(); }
