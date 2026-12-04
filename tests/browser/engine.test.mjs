import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium, firefox, webkit } from 'playwright';

const engineDist = process.env.LIBMEDIA_DIST;
const fixture = process.env.VP8_FIXTURE;
if (!engineDist || !fixture) throw new Error('Set LIBMEDIA_DIST and VP8_FIXTURE to the built player and sample.');

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  if (pathname === '/') {
    res.setHeader('Content-Type', 'text/html');
    res.end('<!doctype html><div id="player" style="width:320px;height:180px"></div><script src="/avplayer/avplayer.js"></script>');
    return;
  }
  if (/^\/(avplayer|decode|resample|stretchpitch)\/[\w.-]+\.(js|wasm)$/.test(pathname)) {
    try {
      const body = await readFile(join(engineDist, pathname.slice(1)));
      res.setHeader('Content-Type', pathname.endsWith('.js') ? 'text/javascript' : 'application/wasm');
      res.end(body);
      return;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        res.writeHead(500).end();
        return;
      }
    }
  }
  res.writeHead(404).end();
});

before(() => new Promise(resolve => server.listen(0, '127.0.0.1', resolve)));
after(() => new Promise(resolve => server.close(resolve)));

for (const [name, engine] of Object.entries({ chromium, firefox, webkit })) {
  test(`${name} links the runtime heap and consumes a VP8 video`, { timeout: 90000 }, async t => {
    const browser = await engine.launch(name === 'firefox' ? {
      headless: false, firefoxUserPrefs: { 'webgl.force-enabled': true },
    } : {});
    t.after(() => browser.close());
    const page = await browser.newPage();
    const pageErrors = new Map();
    page.on('pageerror', error => {
      if (!pageErrors.has(error.message)) pageErrors.set(error.message, error.stack);
    });
    await page.addInitScript(() => {
      window.CHEAP_HEAP_INITIAL = 256;
      window.CHEAP_HEAP_MAXIMUM = 4096;
      window.CHEAP_DISABLE_THREAD = true;
    });
    const decoderRequests = [];
    await page.route('**/decode/vp8*.wasm', async route => {
      decoderRequests.push(route.request().url());
      if (name === 'chromium') await route.fulfill({ status: 404, body: 'Missing decoder' });
      else await route.continue();
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);

    const failed = await page.evaluate(async () => {
      try {
        await AVPlayer.Util.compile({ source: location.origin + '/missing-decoder.wasm' });
        return null;
      } catch (error) {
        return String(error);
      }
    });
    assert.match(failed, /HTTP 404/);
    await page.evaluate(async () => {
      if (!crossOriginIsolated) throw new Error('Shared memory requires an isolated origin');
      if (!document.createElement('canvas').getContext('webgl')) throw new Error('WebGL is unavailable');
      for (const flags of [1, 3]) {
        for (const enableThread of [true, false]) {
          // A one-memory module lets the linker distinguish the rewritten import from the original flags.
          const bytes = Uint8Array.of(0,97,115,109,1,0,0,0, 2,16,1,3,101,110,118,6,109,101,109,111,114,121,2,flags,1,2);
          const { module } = await AVPlayer.Util.compile({ source: bytes }, { enableThread });
          const memory = new WebAssembly.Memory({ initial: 256, maximum: 4096, shared: enableThread });
          await WebAssembly.instantiate(module, { env: { memory } });
          const wrongMemory = new WebAssembly.Memory({ initial: 256, maximum: 4096, shared: !enableThread });
          try {
            await WebAssembly.instantiate(module, { env: { memory: wrongMemory } });
          } catch (error) {
            if (error instanceof WebAssembly.LinkError) continue;
            throw error;
          }
          throw new Error('Engine accepted the wrong memory sharing mode');
        }
      }
    });

    const sample = await readFile(fixture);
    const outcome = await page.evaluate(async ({ base64, native }) => {
      const player = new AVPlayer({
        container: document.querySelector('#player'), wasmBaseUrl: location.origin,
        checkUseMSE: () => false, enableWebCodecs: native, enableHardware: false,
        enableWorker: false, enableWebGPU: false,
      });
      let timeout;
      try {
        const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
        await player.load(new File([bytes], 'sample.webm', { type: 'video/webm' }));
        const ended = new Promise((resolve, reject) => {
          player.on(AVPlayer.Events.ENDED, resolve);
          player.on(AVPlayer.Events.ERROR, () => reject(new Error('Player reported an error')));
          timeout = setTimeout(() => reject(new Error('Video did not reach its end')), 20000);
        });
        await Promise.all([ended, player.play({ video: true, audio: false, subtitle: false })]);
        const { videoFrameDecodeCount, videoFrameRenderCount } = player.getStats();
        return { decoded: Number(videoFrameDecodeCount), rendered: Number(videoFrameRenderCount) };
      } finally {
        clearTimeout(timeout);
        await player.destroy();
        if (AVPlayer.Instances.includes(player)) throw new Error('Destroyed player still registered');
      }
    }, { base64: sample.toString('base64'), native: name === 'chromium' });
    assert.ok(decoderRequests.length > 0, 'The fixture must exercise the WASM lookup');
    assert.ok(outcome.decoded > 0 && outcome.rendered > 0, JSON.stringify(outcome));
    t.diagnostic(JSON.stringify({ engine: name, version: browser.version(), ...outcome,
      fixtureSha256: createHash('sha256').update(sample).digest('hex') }));
    for (const stack of pageErrors.values()) {
      t.diagnostic(stack);
      const location = /\/avplayer\/([\w.-]+\.js):1:(\d+)/.exec(stack);
      if (location) {
        const bundle = await readFile(join(engineDist, 'avplayer', location[1]), 'utf8');
        const column = Number(location[2]) - 1;
        t.diagnostic(bundle.slice(Math.max(0, column - 180), column + 180));
      }
    }
    assert.deepEqual([...pageErrors.keys()], [], 'Playback and teardown must finish without page exceptions');
  });
}
