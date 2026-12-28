import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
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

for (const shared of [true, false]) {
  test(`keeps independent PCM buffers in two concurrent ${shared ? 'shared-memory' : 'transfer'} worklets`, { timeout: 45000 }, async t => {
    const page = await browser.newPage(), errors = [];
    t.after(() => page.close());
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(shared => {
      if (!shared) window.CHEAP_DISABLE_THREAD = true;
      window.pcmBlocks = [];
      window.AudioWorkletNode = new Proxy(AudioWorkletNode, { construct(target, args) {
        const node = Reflect.construct(target, args);
        if (args[1] === 'audio-source-processor') {
          const samples = [];
          pcmBlocks.push(samples);
          node.port.addEventListener('message', ({ data }) => {
            if (data.type === 'notify' && data.data.method === 'outputClock' && data.data.params.duration > 0) {
              samples.push(Math.round(data.data.params.duration * node.context.sampleRate));
            }
          });
        }
        return node;
      } });
    }, shared);
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const input = await readFile(join(process.env.AUDIO_FIXTURE_DIR, 'surround.mka'));
    const result = await page.evaluate(async data => {
      const file = new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], 'surround.mka');
      const players = [];
      try {
        for (const audioWorkletBufferLength of [undefined, 8]) {
          const player = new AVPlayer({ container: document.querySelector('#player'), wasmBaseUrl: location.origin,
            checkUseMSE: () => false, enableWebCodecs: false, enableAudioWorklet: true, enableAudioOutputClock: true,
            audioWorkletBufferLength });
          players.push(player);
          await player.load(file);
          await player.play({ video: false, audio: true, subtitle: false });
        }
        const offsets = pcmBlocks.map(samples => samples.length), deadline = performance.now() + 5000;
        if (offsets.length !== 2) throw Error('Expected two audio output nodes');
        while (pcmBlocks.some((samples, i) => samples.length < offsets[i] + 4) && performance.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 40));
        }
        return { shared: Boolean(CHeap.Config.USE_THREADS), blocks: pcmBlocks.map((samples, i) => samples.slice(offsets[i], offsets[i] + 4)) };
      } finally {
        for (const player of players.reverse()) await player.destroy();
        if (AVPlayer.Instances.length) throw Error('Concurrent audio players remained registered');
      }
    }, input.toString('base64'));
    t.diagnostic(JSON.stringify(result));
    assert.equal(result.shared, shared);
    assert.deepEqual(result.blocks, [Array(4).fill(48 * 128), Array(4).fill(8 * 128)]);
    assert.deepEqual(errors, []);
  });
}

for (const [codec, fileName, frames, remaining, samples] of [
  ['MP2', 'mp2.mka', 84, 42, 84 * 1152 - 480],
  ['Opus', 'opus.mka', 101, 51, 2 * 48000],
]) {
  test(`${codec} keeps exactly the audible samples across priming, interior seek and end padding`, { timeout: 45000 }, async t => {
    const page = await browser.newPage(), errors = [];
    t.after(() => page.close());
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      window.CHEAP_DISABLE_THREAD = true;
      window.CHEAP_HEAP_INITIAL = 512;
      window.clocks = [];
      window.AudioContext = new Proxy(AudioContext, { construct(target, [options]) {
        return Reflect.construct(target, [{ ...options, sampleRate: 48000 }]);
      } });
      window.AudioWorkletNode = new Proxy(AudioWorkletNode, { construct(target, args) {
        const node = Reflect.construct(target, args);
        if (args[1] === 'audio-source-processor') {
          const spans = [];
          clocks.push(spans);
          node.port.addEventListener('message', ({ data }) => {
            if (data.type !== 'notify' || data.data.method !== 'outputClock') return;
            const { mediaTime, duration } = data.data.params;
            if (duration > 0) spans.push([Math.round(mediaTime * 48000), Math.round(duration * 48000)]);
          });
        }
        return node;
      } });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const file = await readFile(join(process.env.AUDIO_FIXTURE_DIR, fileName));
    for (const start of [0, 1000]) {
      const result = await page.evaluate(async ({ base64, start, fileName, webCodecs }) => {
        const player = new AVPlayer({ container: document.querySelector('#player'), wasmBaseUrl: location.origin,
          checkUseMSE: () => false, enableWebCodecs: webCodecs, enableAudioWorklet: true, enableWorker: false,
          enableAudioOutputClock: true, getWasm: webCodecs ? type => ({
            resampler: location.origin + '/resample/resample-simd.wasm',
            stretchpitcher: location.origin + '/stretchpitch/stretchpitch-simd.wasm',
          })[type] : undefined });
        let timer;
        try {
          await player.load(new File([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], fileName));
          if (start) await player.seek(BigInt(start));
          const ended = new Promise((resolve, reject) => {
            player.on(AVPlayer.Events.ENDED, resolve);
            player.on(AVPlayer.Events.ERROR, () => reject(Error('Audio playback failed')));
            timer = setTimeout(() => reject(Error('Audio did not reach EOF')), 15000);
          });
          await player.play({ video: false, audio: true, subtitle: false });
          await ended;
          return { path: player.getStats().audioDecoderPath, frames: Number(player.getStats().audioFrameRenderCount), spans: clocks.at(-1) };
        } finally {
          clearTimeout(timer);
          await player.destroy();
        }
      }, { start, fileName, webCodecs: codec === 'Opus', base64: file.toString('base64') });
      t.diagnostic(JSON.stringify({ start, result }));
      assert.equal(result.path, codec === 'Opus' ? 1 : 2);
      assert.equal(result.frames, start ? remaining : frames);
      let sample = start * 48;
      for (const [first, count] of result.spans) {
        assert.equal(first, sample);
        sample += count;
      }
      assert.equal(sample, samples);
    }
    assert.deepEqual(errors, []);
  });
}

test('switches stereo to 5.1 and back through one six-channel Web Audio graph', { timeout: 45000 }, async t => {
  const page = await browser.newPage(), errors = [];
  t.after(() => page.close());
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => { window.CHEAP_DISABLE_THREAD = true; });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const bytes = await readFile(join(process.env.AUDIO_FIXTURE_DIR, 'surround.mka'));
  const result = await page.evaluate(async data => {
    const context = new AudioContext({ sampleRate: 48000 });
    const actualDevice = context.destination;
    // The runner has a stereo device. Six real graph channels are observable before it downmixes.
    const sink = context.createGain();
    sink.channelCount = 2; sink.channelCountMode = 'explicit'; sink.channelInterpretation = 'discrete';
    Object.defineProperty(sink, 'maxChannelCount', { value: 6 });
    sink.connect(actualDevice);
    Object.defineProperty(context, 'destination', { value: sink });
    AVPlayer.audioContext = context;
    const player = new AVPlayer({ container: document.querySelector('#player'), wasmBaseUrl: location.origin,
      enableWebCodecs: false, enableAudioWorklet: true, enableWorker: false, checkUseMSE: () => false });
    const splitter = context.createChannelSplitter(6);
    const analysers = Array.from({ length: 6 }, (_, index) => {
      const analyser = context.createAnalyser();
      analyser.fftSize = 4096; analyser.smoothingTimeConstant = 0;
      splitter.connect(analyser, index);
      return analyser;
    });
    const spectrum = new Float32Array(2048), stereo = [117, 176, 0, 0, 0, 0], surround = [234, 352, 469, 94, 703, 820];
    async function hear(expected) {
      const started = performance.now();
      let measured, consecutive = 0;
      while (performance.now() - started < 3500) {
        await new Promise(resolve => setTimeout(resolve, 25));
        measured = analysers.map(analyser => {
          analyser.getFloatFrequencyData(spectrum);
          let bin = 1;
          for (let i = 2; i < spectrum.length; i++) if (spectrum[i] > spectrum[bin]) bin = i;
          return spectrum[bin] < -57 ? 0 : bin * context.sampleRate / analyser.fftSize;
        });
        if (measured.every((value, i) => Math.abs(value - expected[i]) < 12)) consecutive++;
        else consecutive = 0;
        if (consecutive >= 4) return { measured, elapsedMs: performance.now() - started };
      }
      throw new Error(`Expected ${expected}, last measured ${measured}, sink width ${sink.channelCount}`);
    }
    try {
      await player.load(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], 'surround.mka'));
      const tracks = player.getStreams().filter(stream => stream.mediaType === 'Audio');
      const channels = tracks.map(stream => stream.codecparProxy.chLayout.nbChannels);
      if (channels.join(',') !== '2,6') throw Error('Unexpected input channel counts: ' + JSON.stringify(channels));
      await player.play({ video: false, audio: true, subtitle: false, audioStreamId: tracks[0].id });
      const output = player.getAudioOutputNode();
      output.connect(splitter);
      const first = await hear(stereo);
      await player.selectAudio(tracks[1].id);
      const second = await hear(surround);
      await player.selectAudio(tracks[0].id);
      const third = await hear(stereo);
      return { sink: sink.channelCount, sameOutput: output === player.getAudioOutputNode(), first, second, third };
    } finally {
      splitter.disconnect(); for (const analyser of analysers) analyser.disconnect();
      await player.destroy(); sink.disconnect();
      if (context.state !== 'closed') await context.close();
      if (AVPlayer.Instances.includes(player)) throw Error('Surround playback remained registered');
    }
  }, bytes.toString('base64'));
  assert.equal(result.sink, 6);
  assert.equal(result.sameOutput, true);
  assert.deepEqual(errors, []);
  t.diagnostic(JSON.stringify({ browser: browser.version(), ...result, sha256: createHash('sha256').update(bytes).digest('hex') }));
});

for (const [codec, family, extension] of [
  ['truehd', 'truehd', 'mka'], ['mlp', 'truehd', 'mka'], ['dca', 'dca', 'mka'], ['alac', 'alac', 'm4a'],
  ['alac', 'alac', 'mka'], ['mp2', 'mp3', 'mka'], ['truehd', 'truehd', 'mp4'], ['truehd', 'truehd', 'ts'],
  ['opus', 'WebCodecs', 'mka'],
]) {
  test(`${family} decodes ${codec} in ${extension} and sends a 480 Hz tone to the Web Audio output`, { timeout: 60000 }, async t => {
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
    const result = await page.evaluate(async ({ base64, name, webCodecs }) => {
      const player = new AVPlayer({ container: document.querySelector('#player'), wasmBaseUrl: location.origin,
        checkUseMSE: () => false, enableWebCodecs: webCodecs, enableAudioWorklet: true, enableWorker: false,
        getWasm: webCodecs ? type => ({
          resampler: location.origin + '/resample/resample-simd.wasm',
          stretchpitcher: location.origin + '/stretchpitch/stretchpitch-simd.wasm',
        })[type] : undefined });
      let analyser, timer, interval;
      try {
        await player.load(new File([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], name));
        const track = player.getStreams().find(stream => stream.mediaType === 'Audio').codecparProxy;
        const source = { codecId: track.codecId, sampleRate: track.sampleRate, channels: track.chLayout.nbChannels };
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
        const { audioFrameDecodeCount, audioFrameRenderCount, audioDecoderPath } = player.getStats();
        return { decoded: Number(audioFrameDecodeCount), rendered: Number(audioFrameRenderCount), peaks,
          source, codecAfterPlayback: track.codecId, audioDecoderPath };
      } finally {
        clearTimeout(timer);
        clearInterval(interval);
        analyser?.disconnect();
        await player.destroy();
        if (AVPlayer.Instances.includes(player)) throw new Error('Audio player remained registered');
      }
    }, { base64: file.toString('base64'), name, webCodecs: family === 'WebCodecs' });
    const expectedFrames = { truehd: 2400, mlp: 2400, dca: 188, alac: 24, mp2: 84, opus: 101 }[codec];
    const expectedCodecId = { truehd: 86060, mlp: 86045, dca: 86020, alac: 86032, mp2: 86016, opus: 86076 }[codec];
    assert.deepEqual(result.source, { codecId: expectedCodecId, sampleRate: 48000, channels: 2 });
    assert.equal(result.codecAfterPlayback, expectedCodecId);
    assert.equal(result.audioDecoderPath, family === 'WebCodecs' ? 1 : 2);
    assert.equal(result.decoded, expectedFrames);
    assert.equal(result.rendered, expectedFrames);
    assert.ok(result.peaks.filter(hz => Math.abs(hz - 480) <= 15).length >= 5, JSON.stringify(result));
    if (family === 'WebCodecs') assert.ok(wasm.every(([path]) => !path.startsWith('/decode/')));
    else assert.ok(wasm.some(([path, status]) => path === `/decode/${family}-simd.wasm` && status === 200));
    assert.ok(wasm.every(([, status]) => status === 200));
    assert.deepEqual(errors, []);
    t.diagnostic(JSON.stringify({ codec, container: extension, decoded: result.decoded, rendered: result.rendered,
      peakHz: result.peaks[Math.floor(result.peaks.length / 2)], fixtureSha256: createHash('sha256').update(file).digest('hex') }));
  });
}

test('opens one companion file, starts on the second audio track and switches its audible output', { timeout: 35000 }, async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const errors = [], decoderLoads = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', response => {
    if (new URL(response.url()).pathname === '/decode/alac-simd.wasm') decoderLoads.push(response.status());
  });
  const source = await readFile(new URL('../../packages/libmedia-custom/src/companion-audio.ts', import.meta.url), 'utf8');
  await page.route('**/companion-audio.js', route => route.fulfill({ contentType: 'text/javascript', body: stripTypeScriptTypes(source) }));
  await page.addInitScript(() => { window.CHEAP_DISABLE_THREAD = true; window.CHEAP_HEAP_INITIAL = 512; });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const file = await readFile(join(process.env.AUDIO_FIXTURE_DIR, 'companion.mka'));
  const result = await page.evaluate(async base64 => {
    const { companionAudioFiles, openCompanionAudio } = await import('/companion-audio.js');
    const input = new File([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], 'companion.mka');
    const associated = { directoryKey: 'film', pathKey: 'film/companion.mka', input };
    const files = companionAudioFiles('film', [associated, { ...associated, input: '/alternate-delivery' }]);
    if (files.length !== 1) throw new Error('Duplicate companion file');
    const player = new AVPlayer({ container: document.querySelector('#player'), wasmBaseUrl: location.origin,
      checkUseMSE: () => false, enableWebCodecs: false, enableAudioWorklet: true, enableWorker: false });
    const session = await openCompanionAudio(files[0], player);
    let analyser;
    try {
      const { tracks } = session;
      await session.select(tracks[1].id);
      const output = player.getAudioOutputNode();
      analyser = output.context.createAnalyser();
      analyser.fftSize = 4096;
      analyser.smoothingTimeConstant = 0;
      output.connect(analyser);
      const spectrum = new Float32Array(analyser.frequencyBinCount);
      async function hear(target, allowTransition) {
        const start = performance.now(), peaks = [];
        let consecutive = 0;
        while (performance.now() - start < 3000) {
          await new Promise(resolve => setTimeout(resolve, 20));
          analyser.getFloatFrequencyData(spectrum);
          let peak = 1;
          for (let bin = 2; bin < spectrum.length; bin++) if (spectrum[bin] > spectrum[peak]) peak = bin;
          if (spectrum[peak] <= -45) continue;
          const hz = peak * output.context.sampleRate / analyser.fftSize;
          peaks.push(hz);
          if (Math.abs(hz - target) <= 15) consecutive++;
          else if (allowTransition) consecutive = 0;
          else throw new Error(`First audible track had a peak at ${hz} Hz, expected ${target}`);
          if (consecutive === 5) return { hz, elapsedMs: performance.now() - start };
        }
        throw new Error(`Did not hear ${target} Hz. Measured ${JSON.stringify(peaks)}`);
      }
      const first = await hear(960, false);
      const startedChange = performance.now();
      await session.select(tracks[0].id);
      const next = await hear(480, true);
      return { tracks, selected: player.getSelectedAudioStreamId(), first, next, switchMs: performance.now() - startedChange };
    } finally {
      analyser?.disconnect();
      await session.destroy();
      if (AVPlayer.Instances.includes(player)) throw new Error('Companion player remained registered');
    }
  }, file.toString('base64'));
  assert.deepEqual(result.tracks.map(({ title, language, channels, sampleRate }) => [title, language, channels, sampleRate]), [
    ['Main', 'eng', 2, 48000], ['Commentary', 'jpn', 2, 48000],
  ]);
  assert.notEqual(result.tracks[0].id, result.tracks[1].id);
  assert.equal(result.selected, result.tracks[0].id);
  assert.deepEqual(decoderLoads, [200]);
  assert.deepEqual(errors, []);
  t.diagnostic(JSON.stringify({ ...result, fixtureSha256: createHash('sha256').update(file).digest('hex') }));
});
