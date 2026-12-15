import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { createEngineServer } from './engine-server.mjs';

const engine = process.platform === 'darwin' ? webkit : chromium;

test(`${engine.name()} links modules against the negotiated memory reservation`, { timeout: 60000 }, async t => {
  const server = createEngineServer(process.env.LIBMEDIA_DIST);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await engine.launch();
  t.after(() => browser.close());
  const cases = [{ name: 'actual' }];
  if (engine === chromium) {
    cases.push({ name: 'touch desktop', memory: 8, refuseAbove: 8192, expected: [32768, 16384, 8192] },
      { name: 'touch desktop with standalone IDL', memory: 8, standalone: false, expected: [32768] },
      { name: 'mobile WebKit IDL', memory: 8, standalone: false, orientation: 0, expected: [16384] },
      { name: 'constrained address space', memory: 8, refuseAbove: 4096, expected: [32768, 16384, 8192, 4096] },
      { name: 'low memory', memory: 2, expected: [8192] });
  }
  for (const profile of cases) {
    const page = await browser.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.addInitScript(profile => {
        window.reservations = [];
        if (profile.memory) {
          for (const [key, value] of Object.entries({ platform: 'MacIntel', maxTouchPoints: 5, deviceMemory: profile.memory })) {
            Object.defineProperty(navigator, key, { value, configurable: true });
          }
        }
        if ('standalone' in profile) Object.defineProperty(navigator, 'standalone', { value: profile.standalone });
        if ('orientation' in profile) Object.defineProperty(window, 'orientation', { value: profile.orientation });
        WebAssembly.Memory = new Proxy(WebAssembly.Memory, { construct(target, args) {
          const descriptor = args[0];
          if (descriptor.address === 'i32' && Number(descriptor.maximum) >= 4096) {
            reservations.push(Number(descriptor.maximum));
            if (Number(descriptor.maximum) > profile.refuseAbove) throw new RangeError('Injected reservation failure');
          }
          return Reflect.construct(target, args);
        } });
      }, profile);
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      const result = await page.evaluate(async () => {
        const { Allocator, Config, Memory } = window.CHeap;
        const before = Allocator.getUsedBytes();
        const left = Allocator.malloc(65536), middle = Allocator.malloc(131072), right = Allocator.malloc(65536);
        const filled = Allocator.getUsedBytes();
        Allocator.free(middle);
        const fragmented = Allocator.getUsedBytes();
        Allocator.free(left); Allocator.free(right);
        const freed = Allocator.getUsedBytes();
        const flags = Config.USE_THREADS ? 3 : 1;
        const source = Uint8Array.of(0,97,115,109,1,0,0,0,2,16,1,3,101,110,118,6,109,101,109,111,114,121,2,flags,1,2);
        const { module } = await AVPlayer.Util.compile({ source }, { enableThread: Config.USE_THREADS });
        await WebAssembly.instantiate(module, { env: { memory: Memory } });
        let workerBytes;
        if (Config.USE_THREADS) {
          const url = URL.createObjectURL(new Blob(['onmessage = async ({ data: { module, memory } }) => {' +
            'try { await WebAssembly.instantiate(module, {env: {memory}}); postMessage(memory.buffer.byteLength) }' +
            'catch (error) { postMessage(String(error)) } }'], { type: 'text/javascript' }));
          const worker = new Worker(url);
          try {
            workerBytes = await new Promise((resolve, reject) => {
              worker.onmessage = event => resolve(event.data); worker.onerror = event => reject(Error(event.message));
              worker.postMessage({ module, memory: Memory });
            });
          } finally { worker.terminate(); URL.revokeObjectURL(url); }
        }
        return { reservations, initial: Config.HEAP_INITIAL, maximum: Config.HEAP_MAXIMUM, bytes: Memory.buffer.byteLength,
          allocation: { before, filled, fragmented, freed }, shared: Config.USE_THREADS, workerBytes, standalone: 'standalone' in navigator,
          orientation: 'orientation' in window, deviceMemory: navigator.deviceMemory };
      });
      const expected = profile.expected ?? [result.deviceMemory > 0 && result.deviceMemory <= 2 ? 8192 :
        result.standalone && result.orientation || result.deviceMemory > 0 && result.deviceMemory <= 4 ? 16384 : 32768];
      if (engine === webkit && profile.name === 'actual') assert.equal(expected[0], 32768, 'Desktop WebKit received a mobile budget');
      t.diagnostic(JSON.stringify({ browser: browser.version(), profile: profile.name, ...result }));
      assert.deepEqual(result.reservations, expected);
      assert.equal(result.maximum, expected.at(-1));
      assert.ok(result.initial >= 256 && result.initial <= 512);
      assert.equal(result.bytes, result.initial * 65536);
      assert.ok(result.allocation.filled - result.allocation.before >= 262144);
      assert.ok(result.allocation.filled - result.allocation.fragmented >= 131072);
      assert.equal(result.allocation.freed, result.allocation.before);
      if (result.shared) assert.equal(result.workerBytes, result.bytes);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  }
});
