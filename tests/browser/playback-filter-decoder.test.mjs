import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { createEngineServer } from './engine-server.mjs';

test('decoded FLAC routes its existing output through EQ and restores the original connection', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mm-decoded-filter-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const movie = join(dir, 'speech.mka');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=f=2200:r=48000:d=30', '-ac', '2', '-c:a', 'flac', movie]);
  const server = createEngineServer(process.env.LIBMEDIA_DIST, process.env.WASM_DIST ?? process.env.LIBMEDIA_DIST);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch({ channel: 'chromium', args: ['--autoplay-policy=no-user-gesture-required'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  for (const [name, path] of [
    ['audio', '../../apps/web/src/playback-audio-filters.ts'],
    ['companion', '../../packages/libmedia-custom/src/companion-audio.ts'],
  ]) {
    const source = await readFile(new URL(path, import.meta.url), 'utf8');
    await page.route('**/modules/' + name, route => route.fulfill({ contentType: 'text/javascript', body: stripTypeScriptTypes(source) }));
  }
  await page.goto('http://127.0.0.1:' + server.address().port);
  const bytes = await readFile(movie);
  const result = await page.evaluate(async data => {
    const { connectFilterAudio } = await import('/modules/audio');
    const { decodedPcmOutput } = await import('/modules/companion');
    // Tap the sum of all signals delivered to the destination. An accidentally retained
    // direct path would increase the measured gain and a lost connection would read silence.
    const context = new AudioContext({ sampleRate: 48000 });
    const output = context.destination, sink = context.createGain();
    sink.channelCount = output.channelCount;
    Object.defineProperty(sink, 'maxChannelCount', { value: output.maxChannelCount });
    sink.connect(output);
    Object.defineProperty(context, 'destination', { value: sink });
    AVPlayer.audioContext = context;
    const player = new AVPlayer({ container: document.querySelector('#player'), wasmBaseUrl: location.origin,
      checkUseMSE: () => false, enableWebCodecs: false, enableAudioWorklet: true });
    const lifetime = new AbortController();
    try {
      await player.load(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], 'speech.mka'));
      await player.play({ audio: true, video: false, subtitle: false });
      const pcm = decodedPcmOutput(player);
      if (pcm?.channels !== 2) throw Error('Expected the live stereo decoder output');
      function meter(node) {
        const analyser = context.createAnalyser();
        analyser.fftSize = 8192; node.connect(analyser);
        const samples = new Float32Array(analyser.fftSize);
        return () => {
          analyser.getFloatTimeDomainData(samples);
          return 10 * Math.log10(samples.reduce((sum, n) => sum + n * n, 0) / samples.length);
        };
      }
      const sinkLevel = meter(sink), originalLevel = meter(pcm.node);
      const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
      async function measure() {
        const first = context.currentTime, deadline = performance.now() + 6000;
        let previous = -Infinity, stable = 0;
        while (performance.now() < deadline) {
          await delay(70);
          const source = originalLevel();
          stable = source > -50 && Math.abs(source - previous) < 0.06 ? stable + 1 : 0;
          previous = source;
          // Use the rendered audio clock. A busy runner can take several wall-clock
          // intervals to fill an analyser window with samples from the new connection.
          if (context.currentTime - first > 0.25 && stable >= 3) return { output: sinkLevel(), source };
        }
        throw Error('The FLAC worklet did not provide steady PCM, last source level ' + previous);
      }
      const before = (await measure()).output;
      await connectFilterAudio(pcm, { equalizer: { kind: 'equalizer', frequencyHz: 2200, q: 0.85, gainDb: 4 } },
        lifetime.signal, () => { throw Error('Decoder output lost'); });
      const filtered = await measure();
      lifetime.abort();
      return { before, enabled: filtered.output, otherBranch: filtered.source, restored: (await measure()).output, context: context.state };
    } finally {
      lifetime.abort();
      await player.destroy();
      if (context.state !== 'closed') await context.close();
    }
  }, bytes.toString('base64'));
  t.diagnostic('Decoded stereo FLAC dBFS ' + JSON.stringify(result));
  assert.ok(Number.isFinite(result.before) && result.before > -50);
  assert.ok(Math.abs(result.enabled - result.before - 4) < 0.15);
  assert.ok(Math.abs(result.otherBranch - result.before) < 0.15);
  assert.ok(Math.abs(result.restored - result.before) < 0.15);
  assert.equal(result.context, 'running');
  assert.deepEqual(errors, []);
});
