import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { before, after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { build, preview } from 'vite';

const config = {
  root: resolve('tests/browser/subtitle-host'), configFile: false, worker: { format: 'es' },
  build: { outDir: resolve('.test-output/subtitle-host'), emptyOutDir: true }, logLevel: 'warn',
};
let server, browser, font, video;
before(async () => {
  await build(config);
  server = await preview({
    ...config, preview: { host: '127.0.0.1', port: 0 }, plugins: [{
      name: 'subtitle-origin-isolation', configurePreviewServer(server) {
        server.middlewares.use((request, response, next) => {
          response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
          if (request.url?.includes('isolated=1')) response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
          next();
        });
      },
    }],
  });
  browser = await chromium.launch();
  font = await readFile(process.env.TTC_FIXTURE);
  video = await readFile(process.env.BLACK_VIDEO);
});
after(async () => { await browser?.close(); await server?.close(); });

const subtitles = `[Script Info]
ScriptType: v4.00+
PlayResX: 320
PlayResY: 180
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Fixture,Caption Fixture,30,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,-1,-1,0,0,100,100,0,0,1,0,0,2,0,0,8,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:09.00,Fixture,,0,0,0,,AAAAA
`;

for (const isolated of [false, true]) {
  test(`loads both TTC faces and draws ASS on a${isolated ? 'n isolated' : ' non-isolated'} origin`, { timeout: 60000 }, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    const workers = new Set(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('worker', worker => { workers.add(worker); worker.on('close', () => workers.delete(worker)); });
    page.on('console', message => { if (message.type() === 'error') t.diagnostic(message.text()); });
    let fontRequests = 0;
    await page.route('**/caption.ttc', route => {
      fontRequests++;
      return route.fulfill({ contentType: 'font/collection', body: font });
    });
    await page.route('**/black.webm', route => route.fulfill({ contentType: 'video/webm', body: video }));
    await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/?isolated=${Number(isolated)}`);
    assert.equal(await page.evaluate(() => crossOriginIsolated), isolated);
    await page.waitForFunction(() => typeof window.createAssOverlay === 'function');
    assert.equal(fontRequests, 0);
    const fonts = await page.evaluate(async subtitles => {
      const video = document.querySelector('video');
      video.src = '/black.webm';
      await video.play();
      window.overlay = await createAssOverlay({ video, subtitles, loadFontAttachments: async signal =>
        [new Uint8Array(await (await fetch('/caption.ttc', { signal })).arrayBuffer()), Uint8Array.of(0)] });
      return { registered: [...document.fonts].map(face => [face.weight, face.style, face.status]), rejected: overlay.rejectedFonts };
    }, subtitles);
    assert.deepEqual(fonts.rejected, [1]);
    assert.ok(fonts.registered.some(([weight, style, status]) => weight === '400' && style === 'normal' && status === 'loaded'));
    assert.ok(fonts.registered.some(([weight, style, status]) => weight === '700' && style === 'italic' && status === 'loaded'));
    assert.equal(fontRequests, 1);
    let whitePixels = 0;
    const deadline = Date.now() + 10000;
    while (whitePixels < 100 && Date.now() < deadline) {
      const { data } = PNG.sync.read(await page.locator('main').screenshot());
      whitePixels = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 220 && data[i + 1] > 220 && data[i + 2] > 220) whitePixels++;
      }
      if (whitePixels < 100) await delay(120);
    }
    assert.ok(whitePixels >= 100, 'The fixture must display white ASS glyphs over its black video');
    assert.ok(workers.size > 0);
    const remaining = await page.evaluate(async () => {
      await overlay.destroy();
      await overlay.destroy();
      return { fonts: document.fonts.size, canvas: document.querySelectorAll('canvas.JASSUB').length };
    });
    assert.deepEqual(remaining, { fonts: 0, canvas: 0 });
    const releaseDeadline = Date.now() + 2000;
    while (workers.size && Date.now() < releaseDeadline) await delay(25);
    assert.equal(workers.size, 0);
    assert.deepEqual(errors, []);
    t.diagnostic(JSON.stringify({ isolated, whitePixels, fixtureSha256: createHash('sha256').update(font).digest('hex') }));
  });
}
