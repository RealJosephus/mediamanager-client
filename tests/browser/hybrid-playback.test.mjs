import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchHybridBrowser, observeHybridRuntime } from './hybrid-browser.mjs';
import { createEngineServer } from './engine-server.mjs';

test('keeps native video aligned to independently decoded audio across pause, seek and signed delays', { timeout: 105000 }, async t => {
  const physical = process.env.HYBRID_HARDWARE === '1', codec = process.env.HYBRID_AUDIO_CODEC ?? 'flac';
  const dir = await mkdtemp(join(tmpdir(), 'mediamanager-hybrid-'));
  let browser, server;
  const interrupt = () => { void browser?.close().catch(() => {}); };
  t.signal.addEventListener('abort', interrupt, { once: true });
  t.after(async () => {
    t.signal.removeEventListener('abort', interrupt);
    try { await browser?.close(); }
    finally {
      try {
        if (server?.listening) {
          const closed = new Promise(resolve => server.close(resolve));
          server.closeAllConnections();
          await closed;
        }
      } finally { await rm(dir, { recursive: true, force: true }); }
    }
  });
  const videoPath = join(dir, 'video.mp4'), audioPath = join(dir, 'audio.mka');
  const ffmpeg = args => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], { timeout: 60000 });
  const filter = physical ? 'format=yuv420p10le,setparams=range=limited:color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc' : 'format=yuv420p';
  const videoOptions = physical ? ['-c:v', 'libx265', '-tag:v', 'hvc1', '-color_primaries', 'bt2020', '-color_trc', 'smpte2084',
    '-colorspace', 'bt2020nc', '-x265-params', 'log-level=error:pools=2:frame-threads=1:keyint=60:bframes=0:hdr10=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:master-display=G(8500,39850)B(6550,2300)R(35400,14600)WP(15635,16450)L(10000000,50):max-cll=1000,400']
    : ['-c:v', 'libx264', '-g', '60', '-bf', '0', '-threads', '1'];
  ffmpeg(['-f', 'lavfi', '-i', `smptehdbars=size=${physical ? '3840x2160' : '160x90'}:rate=60`, '-t', '12',
    '-an', '-vf', filter, ...videoOptions, '-preset', 'ultrafast', '-flags:v', '+bitexact', '-fflags', '+bitexact', '-movflags', '+faststart+write_colr', videoPath]);
  ffmpeg(['-f', 'lavfi', '-i', "aevalsrc=exprs='0.1*sin(2*PI*if(lt(mod(t,2),1),480,960)*t)':s=48000:d=18",
    '-ac', '2', '-c:a', codec, '-strict', '-2', '-flags:a', '+bitexact', '-fflags', '+bitexact', audioPath]);
  const [video, audio] = await Promise.all([readFile(videoPath), readFile(audioPath)]);
  server = createEngineServer(process.env.LIBMEDIA_DIST, process.env.WASM_DIST ?? process.env.LIBMEDIA_DIST);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const launched = await launchHybridBrowser({ channel: physical ? 'msedge' : undefined });
  browser = launched.browser;
  assert.equal(launched.environment.headless, true);
  assert.equal(launched.environment.muted, true);
  assert.ok(launched.environment.gpu.length);
  const page = await browser.newPage(), errors = [], properties = new Map(), decoders = [];
  const runtime = observeHybridRuntime(page);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') t.diagnostic(message.text()); });
  page.on('response', response => {
    if (new URL(response.url()).pathname.startsWith('/decode/')) decoders.push([new URL(response.url()).pathname, response.status()]);
  });
  const cdp = await page.context().newCDPSession(page);
  cdp.on('Media.playerPropertiesChanged', event => { for (const { name, value } of event.properties) properties.set(name, value); });
  await cdp.send('Media.enable');
  t.after(() => t.diagnostic(JSON.stringify({ codec, engine: browser.version(), decoder: properties.get('kVideoDecoderName'),
    platform: properties.get('kIsPlatformVideoDecoder'), decoders, errors,
    videoSha256: createHash('sha256').update(video).digest('hex'), audioSha256: createHash('sha256').update(audio).digest('hex') })));
  for (const name of ['chapters', 'companion-audio', 'hybrid-playback', 'playback-presentation']) {
    const source = await readFile(new URL(`../../packages/libmedia-custom/src/${name}.ts`, import.meta.url), 'utf8');
    await page.route(`**/modules/${name}.ts`, route => route.fulfill({ contentType: 'text/javascript', body: stripTypeScriptTypes(source) }));
  }
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const result = await page.evaluate(async ({ video, audio }) => {
    const { openHybridPlayback } = await import('/modules/hybrid-playback.ts');
    let systemPosition;
    const publish = navigator.mediaSession.setPositionState.bind(navigator.mediaSession);
    navigator.mediaSession.setPositionState = state => { publish(state); systemPosition = state; };
    const file = (encoded, name) => new File([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))], name);
    const players = [], samples = [], audible = [], container = document.querySelector('#player');
    let analyser, spectrum, phase = 'start';
    const session = await openHybridPlayback({ container, video: file(video, 'video.mp4'),
      audio: { directoryKey: 'fixture', pathKey: 'fixture/audio.mka', input: file(audio, 'audio.mka') },
      createPlayer(options) {
        const player = new AVPlayer({ ...options, wasmBaseUrl: location.origin });
        players.push(player);
        return player;
      },
      observe(sample) {
        if (phase === 'end and replay') return;
        samples.push({ phase, ...sample });
        const fraction = sample.audioTime - Math.floor(sample.audioTime);
        if (!analyser || fraction < 0.25 || fraction > 0.75) return;
        analyser.getFloatFrequencyData(spectrum);
        let peak = 1;
        for (let k = 2; k < spectrum.length; k++) if (spectrum[k] > spectrum[peak]) peak = k;
        if (spectrum[peak] > -45) audible.push({ measured: peak * analyser.context.sampleRate / analyser.fftSize,
          expected: Math.floor(sample.audioTime) % 2 === 0 ? 480 : 960 });
      } });
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const started = performance.now();
    async function measure(name, milliseconds) {
      phase = name;
      const deadline = performance.now() + 4500;
      while (performance.now() < deadline) {
        const list = samples.filter(s => s.phase === name);
        if (list.length >= 5 && list.at(-1).displayTime - list[0].displayTime > milliseconds) return;
        await sleep(40);
      }
      throw new Error(`Insufficient ${name} frames. ${JSON.stringify({ samples: samples.slice(-6), clock: players[1].getAudioOutputTimestamp(),
        elapsed: performance.now() - started, audio: String(players[1].currentTime), video: container.querySelector('video')?.currentTime })}`);
    }
    try {
      const id = session.tracks[0].id;
      await session.play(id);
      const videoElement = container.querySelector('video');
      const embedded = videoElement.getBoundingClientRect();
      session.setImmersive(true);
      const expanded = videoElement.getBoundingClientRect();
      if (Math.abs(expanded.width - innerWidth) > 1 || Math.abs(expanded.height - innerHeight) > 1)
        throw new Error('The playing hybrid video did not fill the immersive viewport');
      session.setImmersive(false);
      const restored = videoElement.getBoundingClientRect();
      if (restored.width !== embedded.width || restored.height !== embedded.height)
        throw new Error('The playing hybrid video did not regain its embedded dimensions');
      const output = players[1].getAudioOutputNode();
      analyser = output.context.createAnalyser();
      analyser.fftSize = 4096;
      analyser.smoothingTimeConstant = 0;
      spectrum = new Float32Array(analyser.frequencyBinCount);
      output.connect(analyser);
      await measure('initial', 1450);
      phase = 'transport';
      await session.pause();
      const pausedClock = players[1].getAudioOutputTimestamp();
      await session.seek(5);
      const seekDeadline = performance.now() + 2000;
      while (performance.now() < seekDeadline && Math.abs((systemPosition?.position ?? 0) - 5) > 0.25) await sleep(20);
      if (!systemPosition || Math.abs(systemPosition.position - 5) > 0.25 || Math.abs(systemPosition.duration - 12) > 0.25
        || systemPosition.playbackRate !== 1 || navigator.mediaSession.playbackState !== 'paused')
        throw new Error('Incorrect paused hybrid media session position: ' + JSON.stringify(systemPosition));
      await session.play(id);
      session.setAudioDelay(250);
      await measure('delayed', 1500);
      session.setAudioDelay(-250);
      await measure('advanced', 1500);
      const surface = container.querySelector('video');
      const quality = surface.getVideoPlaybackQuality();
      const { audioPacketBatches: packetBatches, audioFrameBatches: frameBatches } = players[1].getStats();
      const frame = new VideoFrame(surface);
      let color;
      try { color = frame.colorSpace.toJSON(); } finally { frame.close(); }
      phase = 'late clock read';
      const readOutput = players[1].getAudioOutputTimestamp;
      let stalledAt, resumedAt;
      players[1].getAudioOutputTimestamp = function () {
        const stamp = readOutput.call(this);
        if (!stamp) return stamp;
        this.getAudioOutputTimestamp = readOutput;
        stalledAt = performance.now();
        while (performance.now() - stalledAt < 45) { /* Hold one rendering task before the element clock read. */ }
        resumedAt = performance.now();
        return readOutput.call(this) ?? stamp;
      };
      await measure('late clock read', 180);
      const late = samples.find(s => s.phase === 'late clock read' && s.clockReadTime >= resumedAt && s.callbackTime <= stalledAt);
      if (!late) throw new Error('The delayed native callback did not report both timestamps');
      const target = late.videoTime - late.driftMs / 1000;
      const legacyError = (late.elementTime + late.playbackRate * (late.displayTime - late.callbackTime) / 1000 - target) * 1000;
      const delayedRead = { milliseconds: late.clockReadTime - late.callbackTime, clockDrift: late.clockDriftMs,
        frameDrift: late.driftMs, staleProjection: legacyError };
      phase = 'end and replay';
      session.setAudioDelay(0);
      await session.seek(11.5);
      const deadline = performance.now() + 5000;
      while (performance.now() < deadline && (!surface.ended || players[1].getAudioOutputTimestamp() !== null)) await sleep(30);
      const atEnd = { ended: surface.ended, video: surface.currentTime, duration: surface.duration,
        buffered: Array.from({ length: surface.buffered.length }, (_, i) => [surface.buffered.start(i), surface.buffered.end(i)]),
        clock: players[1].getAudioOutputTimestamp(), media: navigator.mediaSession.playbackState,
        audioSeconds: Number(players[1].currentTime) / 1000, audioDuration: Number(players[1].getDuration()) / 1000 };
      await session.play(id);
      const limit = performance.now() + 3500;
      while (performance.now() < limit) {
        const audio = players[1].getAudioOutputTimestamp()?.mediaTime;
        if (surface.currentTime > 0.12 && surface.currentTime < 2 && audio !== undefined && audio >= 0 && audio < 2) break;
        await sleep(30);
      }
      const replay = { video: surface.currentTime, audio: players[1].getAudioOutputTimestamp()?.mediaTime, state: navigator.mediaSession.playbackState };
      return { samples, audible, pausedClock, atEnd, replay, delayedRead, packetBatches, frameBatches, native: players[0].isMSE(), software: !players[1].isMSE(),
        width: surface.videoWidth, height: surface.videoHeight, total: quality.totalVideoFrames, dropped: quality.droppedVideoFrames, color };
    } finally {
      analyser?.disconnect();
      await session.destroy();
      if (container.children.length || players.some(player => AVPlayer.Instances.includes(player))) throw new Error('Hybrid players remained mounted');
    }
  }, { video: video.toString('base64'), audio: audio.toString('base64') });
  const { samples, audible, ...details } = result;
  const phases = {};
  for (const phase of ['initial', 'delayed', 'advanced']) {
    const seen = samples.filter(sample => sample.phase === phase);
    const settled = seen.filter(sample => sample.displayTime - seen[0].displayTime >= 650);
    const drift = settled.map(sample => Math.abs(sample.driftMs)).sort((a, b) => a - b);
    phases[phase] = { frames: drift.length, p50: drift[Math.floor(drift.length * 0.5)],
      p95: drift[Math.floor(drift.length * 0.95)], max: drift.at(-1), firstDrift: seen[0].driftMs, lastDrift: seen.at(-1).driftMs };
  }
  const correct = audible.filter(({ measured, expected }) => Math.abs(measured - expected) < 15).length;
  const execution = await runtime();
  t.diagnostic(JSON.stringify({ ...details, execution, phases, audible: audible.length, correct }));
  assert.ok(execution.isolated && execution.sharedHeap && execution.workers.length > 0, JSON.stringify(execution));
  assert.ok(result.native && result.software);
  if (codec === 'truehd' || codec === 'mlp') {
    assert.ok(result.packetBatches > 0, 'No buffered lossless packets shared a worker reply');
    assert.ok(result.frameBatches > 0, 'No decoded lossless frames shared a renderer reply');
  } else assert.deepEqual([result.packetBatches, result.frameBatches], [0, 0]);
  assert.equal(result.pausedClock, null);
  assert.ok(result.delayedRead.milliseconds >= 44 && result.delayedRead.staleProjection - result.delayedRead.clockDrift > 30,
    JSON.stringify(result.delayedRead));
  assert.ok(result.atEnd.ended && result.atEnd.clock === null && result.atEnd.media === 'paused', JSON.stringify(result.atEnd));
  assert.ok(result.atEnd.video > 11.9 && Math.abs(result.atEnd.duration - result.atEnd.video) < 0.02);
  assert.ok(result.atEnd.audioDuration >= 17.9 && result.atEnd.audioSeconds < 13, JSON.stringify(result.atEnd));
  assert.ok(result.replay.video > 0.1 && result.replay.video < 2 && result.replay.audio >= 0
    && result.replay.audio < 2 && result.replay.state === 'playing', JSON.stringify(result.replay));
  assert.ok(correct >= 10 && correct >= audible.length * 0.9, JSON.stringify({ correct, samples: audible.length }));
  for (const stats of Object.values(phases)) assert.ok(stats.frames >= 5 && stats.p50 < 15, JSON.stringify(phases));
  if (physical) {
    assert.deepEqual([result.width, result.height, result.color.primaries, result.color.transfer], [3840, 2160, 'bt2020', 'pq']);
    assert.equal(properties.get('kIsPlatformVideoDecoder'), 'true');
  }
  assert.ok(decoders.some(([path, status]) => path.includes(`/${codec}-`) && status === 200));
  if (!physical && codec === 'flac') await t.test('binds reordered embedded streams by index and a separate soundtrack by file order', async () => {
    const mixed = join(dir, 'mixed.mkv');
    ffmpeg(['-i', videoPath, '-i', audioPath, '-f', 'lavfi', '-i', 'sine=frequency=375:sample_rate=48000:duration=12',
      '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'copy', '-c:a', 'flac', '-t', '12', mixed]);
    const selections = await page.evaluate(async ({ video, mixed, audio }) => {
      const { openHybridPlayback } = await import('/modules/hybrid-playback.ts');
      const file = (encoded, name) => new File([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))], name);
      const main = { directoryKey: 'fixture', pathKey: 'video', input: file(mixed, 'mixed.mkv') };
      const sidecar = { directoryKey: 'fixture', pathKey: 'audio', input: file(audio, 'commentary.mka') };
      const players = [];
      const session = await openHybridPlayback({
        container: document.querySelector('#player'), video: file(video, 'video.mp4'), audio: main,
        libraryAudio: [
          { file: main, ext: 'mkv', containerIndices: true, tracks: [{ index: 2 }, { index: 1 }] },
          { file: sidecar, ext: 'mka', tracks: [{ index: 9 }] },
        ],
        createPlayer(options) {
          const player = new AVPlayer({ ...options, wasmBaseUrl: location.origin });
          players.push(player);
          return player;
        },
      });
      const selected = player => player.getStreams().find(stream =>
        stream.mediaType === 'Audio' && stream.id === player.getSelectedAudioStreamId())?.index;
      try {
        await session.play(2);
        const results = [selected(players[1])];
        await session.selectAudio(1);
        results.push(selected(players[1]));
        await session.selectAudio(9);
        results.push(selected(players[2]));
        await session.selectAudio(2);
        results.push(selected(players[1]));
        return results;
      } finally { await session.destroy(); }
    }, { video: video.toString('base64'), mixed: (await readFile(mixed)).toString('base64'), audio: audio.toString('base64') });
    assert.deepEqual(selections, [2, 1, 0, 2]);
  });
  await t.test('a stalled video open never starts the independent soundtrack and can be cancelled', async () => {
    const result = await page.evaluate(async () => {
      const { openHybridPlayback } = await import('/modules/hybrid-playback.ts');
      const container = document.querySelector('#player');
      const started = Promise.withResolvers();
      let audioStarts = 0, destroyed = 0;
      const session = await openHybridPlayback({ container, video: 'movie.mp4',
        audio: { directoryKey: 'fixture', pathKey: 'fixture/audio.mka', input: 'audio.mka' },
        createPlayer() {
          return {
            async load() {}, getDuration: () => 18000n,
            getStreams: () => [{ id: 1, index: 0, mediaType: 'Audio', metadata: {}, codecparProxy: { chLayout: {} } }],
            getSelectedAudioStreamId: () => -1,
            async play({ video }) {
              if (video) { started.resolve(); return new Promise(() => {}); }
              audioStarts++;
            },
            async pause() {}, async destroy() { destroyed++; },
          };
        } });
      const opening = session.play(1).then(() => false, () => true);
      await started.promise;
      await new Promise(resolve => setTimeout(resolve, 50));
      await session.destroy();
      return { cancelled: await opening, audioStarts, destroyed, children: container.children.length };
    });
    assert.deepEqual(result, { cancelled: true, audioStarts: 0, destroyed: 2, children: 0 });
  });
  await t.test('holds the companion clock when a video segment stalls and respects a manual pause', async () => {
    execFileSync('ffmpeg', ['-loglevel', 'error', '-i', 'video.mp4', '-c', 'copy', '-f', 'hls', '-hls_time', '1',
      '-hls_list_size', '0', '-hls_segment_type', 'fmp4', '-hls_segment_filename', 'part%d.m4s', 'movie.m3u8'], { cwd: dir });
    const firstGap = Promise.withResolvers(), secondGap = Promise.withResolvers();
    await page.context().route('**/underflow/**', async route => {
      const name = new URL(route.request().url()).pathname.split('/').pop();
      const part = /^part(\d+)\.m4s$/.exec(name);
      if (!part && name !== 'movie.m3u8' && name !== 'init.mp4') return route.fulfill({ status: 404 });
      if (part && Number(part[1]) >= 4) await firstGap.promise;
      if (part && Number(part[1]) >= 8) await secondGap.promise;
      await route.fulfill({ path: join(dir, name), contentType: name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4' });
    });
    try {
      await page.evaluate(async encoded => {
        const { openHybridPlayback } = await import('/modules/hybrid-playback.ts');
        const container = document.querySelector('#player'), players = [];
        const input = new File([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))], 'audio.mka');
        const session = await openHybridPlayback({ container, video: location.origin + '/underflow/movie.m3u8',
          audio: { directoryKey: 'fixture', pathKey: 'fixture/audio.mka', input },
          createPlayer(options) {
            const player = new AVPlayer({ ...options, wasmBaseUrl: location.origin });
            players.push(player);
            return player;
          } });
        window.bufferTest = { session, software: players[1], surface: () => container.querySelector('video') };
        await session.play(session.tracks[0].id);
      }, audio.toString('base64'));
      const waitForSound = minimum => page.waitForFunction(time => bufferTest.surface().currentTime > time
        && bufferTest.software.getAudioOutputTimestamp()?.mediaTime > time, minimum, { timeout: 10000 });
      const waitForGap = minimum => page.waitForFunction(time => {
        const surface = bufferTest.surface();
        return surface.currentTime > time && surface.readyState < surface.HAVE_FUTURE_DATA && !surface.paused
          && !surface.ended && bufferTest.software.getAudioOutputTimestamp() === null;
      }, minimum, { timeout: 10000 });
      await waitForSound(0.25);
      await waitForGap(2.5);
      const held = await page.evaluate(async () => {
        const audio = bufferTest.software, before = audio.currentTime;
        await new Promise(resolve => setTimeout(resolve, 250));
        return { advance: Number(audio.currentTime - before), clock: audio.getAudioOutputTimestamp(), state: navigator.mediaSession.playbackState };
      });
      assert.deepEqual(held, { advance: 0, clock: null, state: 'playing' });
      firstGap.resolve();
      await waitForSound(4.5);
      await waitForGap(6.5);
      await page.evaluate(() => bufferTest.session.pause());
      const delivery = page.waitForResponse(response => response.url().endsWith('/underflow/part8.m4s') && response.ok(), { timeout: 10000 });
      secondGap.resolve();
      await (await delivery).finished();
      // The paused MSE pipeline can defer appending a delivered segment until play resumes.
      assert.ok(await page.evaluate(() => bufferTest.surface().paused && bufferTest.software.getAudioOutputTimestamp() === null
        && navigator.mediaSession.playbackState === 'paused'));
      await page.evaluate(() => bufferTest.session.play(bufferTest.session.tracks[0].id));
      await waitForSound(8.5);
    } catch (error) {
      t.diagnostic(JSON.stringify(await page.evaluate(() => {
        const probe = window.bufferTest, surface = probe?.surface();
        return surface && { video: surface.currentTime, ready: surface.readyState, paused: surface.paused,
          audio: Number(probe.software.currentTime), clock: probe.software.getAudioOutputTimestamp(),
          buffered: Array.from({ length: surface.buffered.length }, (_, i) => [surface.buffered.start(i), surface.buffered.end(i)]) };
      })));
      throw error;
    } finally {
      firstGap.resolve(); secondGap.resolve();
      await page.evaluate(async () => { await window.bufferTest?.session.destroy(); delete window.bufferTest; });
    }
    assert.ok(await page.evaluate(() => !document.querySelector('#player').children.length && AVPlayer.Instances.length === 0));
  });
  await t.test('PCM refills ahead of playback after a late decoder reply and a drained pause', async () => {
    const probe = await browser.newPage();
    try {
      await probe.goto(`http://127.0.0.1:${server.address().port}/`);
      const observed = await probe.evaluate(async encoded => {
        const player = new AVPlayer({ container: document.querySelector('#player'), wasmBaseUrl: location.origin,
          enableAudioWorklet: false, enableWebCodecs: false, enableAudioOutputClock: true, checkUseMSE: () => false });
        await player.load(new File([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))], 'audio.mka'));
        const start = AudioBufferSourceNode.prototype.start;
        const starts = [];
        let finishingFirst = false, reused = false;
        AudioBufferSourceNode.prototype.start = function (...args) {
          if (finishingFirst) reused = true;
          starts.push({ lead: args[0] - this.context.currentTime, duration: this.buffer.duration });
          if (starts.length === 1) {
            // End the first block before the decoder can reply with the second.
            queueMicrotask(() => {
              finishingFirst = true;
              this.dispatchEvent(new Event('ended'));
              finishingFirst = false;
            });
            return;
          }
          return start.apply(this, args);
        };
        async function replenished() {
          const until = performance.now() + 2000;
          while (performance.now() < until) {
            if (starts.some(({ lead, duration }) => lead > 1.25 * duration)) return true;
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          return false;
        }
        try {
          await player.play({ audio: true, video: false, subtitle: false });
          const filled = await replenished();
          await player.pause();
          await new Promise(resolve => setTimeout(resolve, 350));
          starts.length = 0;
          await player.play();
          return { filled, resumed: await replenished(), reused };
        } finally { await player.destroy(); }
      }, audio.toString('base64'));
      assert.deepEqual(observed, { filled: true, resumed: true, reused: false });
    } finally { await probe.close(); }
  });
  assert.deepEqual(errors, []);
});
