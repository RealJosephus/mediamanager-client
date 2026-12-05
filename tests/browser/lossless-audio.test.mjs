import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { before, after, test } from 'node:test';
import { chromium } from 'playwright';
import { createEngineServer } from './engine-server.mjs';

const server = createEngineServer(process.env.LIBMEDIA_DIST, process.env.WASM_DIST);
let browser;
before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
});
after(async () => { await browser?.close(); await new Promise(resolve => server.close(resolve)); });

for (const [codec, family, extension] of [
  ['truehd', 'truehd', 'mka'], ['mlp', 'truehd', 'mka'], ['dca', 'dca', 'mka'], ['alac', 'alac', 'm4a'],
  ['alac', 'alac', 'mka'],
]) {
  test(`freshly linked ${codec} decoder sends a 480 Hz tone from ${extension} to the Web Audio output`, { timeout: 60000 }, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    const wasm = [], errors = [];
    page.on('response', response => {
      if (response.url().endsWith('.wasm')) wasm.push([new URL(response.url()).pathname, response.status()]);
    });
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') t.diagnostic(message.text()); });
    t.after(() => t.diagnostic(JSON.stringify({ wasm, errors })));
    await page.addInitScript(() => { window.CHEAP_DISABLE_THREAD = true; window.CHEAP_HEAP_INITIAL = 512; });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const name = `${codec}.${extension}`;
    const file = await readFile(join(process.env.AUDIO_FIXTURE_DIR, name));
    const result = await page.evaluate(async ({ base64, name }) => {
      const player = new AVPlayer({ container: document.querySelector('#player'), wasmBaseUrl: location.origin,
        checkUseMSE: () => false, enableWebCodecs: false, enableAudioWorklet: true, enableWorker: false });
      let analyser, timer, interval;
      try {
        await player.load(new File([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], name));
        const ended = new Promise((resolve, reject) => {
          player.on(AVPlayer.Events.ENDED, resolve);
          player.on(AVPlayer.Events.ERROR, () => reject(new Error('Audio playback failed')));
          timer = setTimeout(() => reject(new Error('Audio playback did not reach EOF')), 15000);
        });
        const peaks = [];
        await Promise.all([ended, (async () => {
          await player.play({ video: false, audio: true, subtitle: false });
          const output = player.getAudioOutputNode();
          analyser = output.context.createAnalyser();
          analyser.fftSize = 4096;
          analyser.smoothingTimeConstant = 0;
          output.connect(analyser);
          const spectrum = new Float32Array(analyser.frequencyBinCount);
          interval = setInterval(() => {
            analyser.getFloatFrequencyData(spectrum);
            let peak = 1;
            for (let i = 2; i < spectrum.length; i++) if (spectrum[i] > spectrum[peak]) peak = i;
            if (spectrum[peak] > -45) peaks.push(peak * output.context.sampleRate / analyser.fftSize);
          }, 20);
        })()]);
        const { audioFrameDecodeCount, audioFrameRenderCount } = player.getStats();
        return { decoded: Number(audioFrameDecodeCount), rendered: Number(audioFrameRenderCount), peaks };
      } finally {
        clearTimeout(timer);
        clearInterval(interval);
        analyser?.disconnect();
        await player.destroy();
        if (AVPlayer.Instances.includes(player)) throw new Error('Audio player remained registered');
      }
    }, { base64: file.toString('base64'), name });
    const expectedFrames = { truehd: 2400, mlp: 2400, dca: 188, alac: 24 }[codec];
    assert.equal(result.decoded, expectedFrames);
    assert.equal(result.rendered, expectedFrames);
    assert.ok(result.peaks.filter(hz => Math.abs(hz - 480) <= 15).length >= 5, JSON.stringify(result));
    assert.ok(wasm.some(([path, status]) => path === `/decode/${family}-simd.wasm` && status === 200));
    assert.ok(wasm.every(([, status]) => status === 200));
    assert.deepEqual(errors, []);
    t.diagnostic(JSON.stringify({ codec, container: extension, decoded: result.decoded, rendered: result.rendered,
      peakHz: result.peaks[Math.floor(result.peaks.length / 2)], fixtureSha256: createHash('sha256').update(file).digest('hex') }));
  });
}
