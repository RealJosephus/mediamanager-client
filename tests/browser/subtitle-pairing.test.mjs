import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { build, preview } from 'vite';
import { dvdPalette, presentationGraphics } from '../subtitles/bitmap-fixture.mjs';
import { compareEmbeddedPair } from './embedded-pair.mjs';

const root = resolve('tests/browser/subtitle-host');
const outDir = resolve('.test-output/subtitle-pairing');
const evidence = resolve(outDir, 'evidence');
const config = {
  root, configFile: false, worker: { format: 'es' }, logLevel: 'warn',
  build: { outDir, emptyOutDir: true, rolldownOptions: { input: resolve(root, 'pairing.html') } },
};
let browser, server;

before(async () => {
  await build(config);
  await mkdir(evidence, { recursive: true });
  await mkdir(resolve(outDir, 'avplayer'), { recursive: true });
  await copyFile(resolve(process.env.LIBMEDIA_DIST, 'avplayer/pgs.js'), resolve(outDir, 'avplayer/pgs.js'));
  await copyFile(process.env.TTC_FIXTURE, resolve(outDir, 'caption.ttc'));
  execFileSync('ffmpeg', ['-v', 'error', '-stream_loop', '8', '-i', process.env.BLACK_VIDEO,
    '-map', '0:v:0', '-c:v', 'copy', resolve(outDir, 'clock.webm')]);
  // Both bitmap codecs place the authored display at the top of the frame.
  // Their 0–6 s and 9–15 s windows overlap only part of each dialogue cue.
  const sup = resolve(outDir, 'graphics.sup');
  await writeFile(sup, presentationGraphics({ x: 300, y: 96 }));
  execFileSync('ffmpeg', ['-v', 'error', '-fix_sub_duration', '-i', sup, '-map', '0:s:0', '-c:s', 'dvdsub',
    '-palette', dvdPalette, '-f', 'matroska', resolve(outDir, 'graphics.mks')]);
  execFileSync('ffmpeg', ['-v', 'error', '-fix_sub_duration', '-i', sup, '-map', '0:s:0', '-c:s', 'dvbsub',
    '-f', 'matroska', resolve(outDir, 'broadcast.mks')]);
  // Keep the encoder's page, CLUT and object segments and their actual PTS.
  const broadcast = resolve(outDir, 'broadcast.mks');
  const { packets } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_packets', '-show_entries',
    'packet=pts_time,size', '-select_streams', 's:0', '-of', 'json', broadcast], { encoding: 'utf8' }));
  const payloads = execFileSync('ffmpeg', ['-v', 'error', '-i', broadcast, '-map', '0:s:0', '-c:s', 'copy', '-f', 'data', 'pipe:1']);
  let at = 0;
  const records = packets.map(({ pts_time, size }) => {
    const header = Buffer.alloc(10);
    header.write('DV');
    header.writeUInt32BE(Math.round(Number(pts_time) * 90000), 2);
    header.writeUInt32BE(Number(size), 6);
    const data = payloads.subarray(at, at + Number(size));
    at += Number(size);
    return Buffer.concat([header, data]);
  });
  assert.equal(at, payloads.length);
  await writeFile(resolve(outDir, 'broadcast.dvb'), Buffer.concat(records));
  for (const [name, position, path] of [
    ['drawing', '132,36', 'm 0 0 l 56 0 56 18 0 18'],
    ['frame', '110,20', 'm 0 0 l 100 0 100 50 0 50 m 10 8 l 10 42 90 42 90 8'],
  ]) {
    await writeFile(resolve(outDir, name + '.ass'), [
      '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 320', 'PlayResY: 180', '[V4+ Styles]',
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
      'Style: Box,Caption Fixture,30,&H3000BBFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1',
      '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:01.00,0:00:08.00,Box,,0,0,0,,{\\an7\\pos(' + position + ')\\p1}' + path, '',
    ].join('\n'));
  }
  await writeFile(resolve(outDir, 'dialogue.ass'), [
    '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 320', 'PlayResY: 180', '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Fixture,Caption Fixture,30,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,-1,-1,0,0,100,100,0,0,1,0,0,2,0,0,8,1',
    '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:01.00,0:00:08.00,Fixture,,0,0,0,,AAAAA',
    'Dialogue: 0,0:00:12.00,0:00:15.00,Fixture,,0,0,0,,AAAAA', '',
  ].join('\n'));
  await writeFile(resolve(outDir, 'dialogue.srt'), [
    '1', '00:00:01,000 --> 00:00:08,000', 'First line of dialogue', '',
    '2', '00:00:12,000 --> 00:00:15,000', 'Second line of dialogue', '',
  ].join('\n'));
  server = await preview({ ...config, preview: { host: '127.0.0.1', port: 0 } });
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await server?.close(); });

// Inspect the final composited screenshot. A blank OffscreenCanvas, an
// invisible native text track or a stale bitmap must all fail independently.
function pixels(png) {
  const { width, height, data } = PNG.sync.read(png);
  assert.deepEqual([width, height], [320, 180]);
  let graphic = 0, dialogue = 0, stray = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4;
    if (Math.min(data[i], data[i + 1], data[i + 2]) < 200) continue;
    if (x >= 128 && x < 192 && y >= 30 && y < 60) graphic++;
    else if (y >= 120) dialogue++;
    else stray++;
  }
  return { graphic, dialogue, stray };
}

for (const [dialogue, graphic] of [['ass', 'pgs'], ['srt', 'vobsub']]) {
  const name = dialogue + '-' + graphic;
  test(name + ' pair on one presented video frame follows seeks, offsets and independent shutdown', { timeout: 60000 }, async t => {
    const page = await browser.newPage({ viewport: { width: 320, height: 180 }, deviceScaleFactor: 1 });
    t.after(() => page.close());
    const errors = [], frames = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') t.diagnostic(message.text()); });
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/pairing.html');
    const picture = await page.evaluate(() => window.pairing.open());
    assert.equal(picture.width, 320);
    assert.equal(picture.height, 180);
    assert.ok(picture.duration > 17);
    const surface = page.locator('main');
    const enable = kind => page.evaluate(kind => window.pairing.enable(kind), kind);
    const disable = kind => page.evaluate(kind => window.pairing.disable(kind), kind);
    const offset = (kind, ms) => page.evaluate(([kind, ms]) => window.pairing.delay(kind, ms), [kind, ms]);
    let presented;
    async function seek(seconds) {
      presented = await page.evaluate(seconds => window.pairing.seek(seconds), seconds);
      assert.ok(Math.abs(presented - seconds) < 0.125);
    }
    async function capture(label, showDialogue, showGraphic) {
      const deadline = Date.now() + 5000;
      let png, score, matched;
      do {
        png = await surface.screenshot();
        score = pixels(png);
        const text = dialogue === 'ass' ? score.dialogue >= 1800 && score.dialogue <= 2350 : score.dialogue >= 60;
        const bitmap = score.graphic >= 650 && score.graphic <= 1100;
        matched = score.stray === 0 && (showDialogue ? text : score.dialogue === 0) && (showGraphic ? bitmap : score.graphic === 0);
        if (!matched) await delay(50);
      } while (!matched && Date.now() < deadline);
      const clock = await page.locator('video').evaluate(video => ({ time: video.currentTime, paused: video.paused }));
      const record = { label, presented, ...clock, ...score, sha256: createHash('sha256').update(png).digest('hex') };
      frames.push(record);
      await writeFile(resolve(evidence, name + '-' + label + '.png'), png);
      await writeFile(resolve(evidence, name + '.json'), JSON.stringify({ chromium: browser.version(), frames }, null, 2));
      t.diagnostic(JSON.stringify({ name, ...record }));
      assert.deepEqual(errors, []);
      assert.ok(clock.paused && Math.abs(clock.time - presented) < 0.125);
      assert.ok(matched, name + ' ' + label + ' ' + JSON.stringify(score));
    }

    await enable(graphic);
    await enable(dialogue);
    await seek(2);
    await capture('01-both', true, true);
    assert.ok(page.workers().some(worker => worker.url().includes('bitmap-subtitle-worker')));
    if (dialogue === 'ass') assert.ok(page.workers().length >= 2);
    await seek(7);
    await capture('02-dialogue', true, false);
    await seek(10);
    await capture('03-graphic', false, true);
    await seek(13);
    await capture('04-both', true, true);
    await seek(17);
    await capture('05-clear', false, false);
    await seek(2);
    await capture('06-back', true, true);
    await offset(graphic, 3000);
    await capture('07-shift-graphic', true, false);
    await offset(graphic, 0);
    await offset(dialogue, 3000);
    await capture('08-shift-dialogue', false, true);
    await offset(dialogue, 0);
    await capture('09-reset', true, true);
    await disable(dialogue);
    await capture('10-disable-dialogue', false, true);
    await enable(dialogue);
    await capture('11-rejoin', true, true);
    await disable(graphic);
    await capture('12-disable-graphic', true, false);
    await disable(dialogue);
    await capture('13-stop', false, false);
    assert.equal(await page.locator('canvas, track, .bitmap-subtitles').count(), 0);
    assert.equal(await page.evaluate(() => document.fonts.size), 0);
    const deadline = Date.now() + 2000;
    while (page.workers().length && Date.now() < deadline) await delay(25);
    assert.equal(page.workers().length, 0);
    assert.deepEqual(errors, []);
  });
}

test('a later PGS clear does not blank or extend a paused composition', { timeout: 30000 }, async t => {
  const page = await browser.newPage({ viewport: { width: 320, height: 180 }, deviceScaleFactor: 1 });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/pairing.html');
  await page.evaluate(async () => {
    await window.pairing.open();
    await window.pairing.seek(2);
    await window.pairing.enable('embedded');
    await window.offerDisplay(0, 0, 3000);
  });
  const canvas = page.locator('.bitmap-subtitles canvas');
  await canvas.waitFor();
  const observed = await canvas.evaluate(async node => {
    const changes = [];
    const observer = new MutationObserver(records => changes.push(...records.map(change => change.attributeName)));
    observer.observe(node, { attributes: true, attributeFilter: ['hidden', 'width', 'height'] });
    await window.offerDisplay(1, 6000);
    await window.offerDisplay(2, 9000);
    observer.disconnect();
    return { changes, hidden: node.hidden, alpha: node.getContext('2d').getImageData(5, 5, 1, 1).data[3] };
  });
  assert.deepEqual(observed, { changes: [], hidden: false, alpha: 255 });
  await page.evaluate(() => window.pairing.delay('embedded', -2000));
  await canvas.waitFor({ state: 'hidden' });
  await page.evaluate(() => window.pairing.delay('embedded', 0));
  await canvas.waitFor();
  await page.evaluate(() => window.offerDisplay(1, 0));
  await canvas.waitFor({ state: 'hidden' });
  await page.evaluate(() => window.pairing.disable('embedded'));
  assert.deepEqual(errors, []);
});

// Compare the actual final RGBA colours at device-pixel coordinates. An opaque
// rectangle, a translucent ASS drawing and an empty centre all stress different
// parts of mask extraction. Never read a worker canvas for the assertion.
for (const second of ['twin', 'vobsub', 'dvb', 'broadcast', 'drawing', 'frame']) {
  test('PGS and ' + second + ' retain the exact visible pixels after placement', { timeout: 45000 }, async t => {
    const page = await browser.newPage({ viewport: { width: 320, height: 180 }, deviceScaleFactor: 1 });
    t.after(() => page.close());
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/pairing.html');
    await page.evaluate(async kind => {
      await window.pairing.open();
      await window.pairing.seek(2);
      await window.pairing.enable('pgs');
      await window.pairing.enable(kind);
    }, second);
    await page.waitForFunction(() => document.querySelectorAll('canvas[data-fixture]').length === 2);
    async function read(name, hidden) {
      const png = await page.locator('main').screenshot({
        style: 'video{opacity:0!important}' + (hidden ? '[data-fixture="' + hidden + '"]{visibility:hidden!important}' : ''),
      });
      await writeFile(resolve(evidence, 'collision-' + second + '-' + name + '.png'), png);
      const { width, height, data } = PNG.sync.read(png);
      assert.deepEqual([width, height], [320, 180]);
      const ink = new Map();
      for (let i = 0; i < width * height; i++) {
        const color = data.readUInt32BE(i * 4);
        if (color >>> 8) ink.set(i, color);
      }
      assert.ok(ink.size > 200, name + ' must contain a complete visible subtitle');
      return ink;
    }
    const primary = await read('primary', second), secondary = await read('secondary', 'pgs');
    const intersection = [...primary.keys()].filter(i => secondary.has(i)).length;
    if (second === 'frame') assert.equal(intersection, 0);
    else assert.ok(intersection > 100, 'The fixture must visibly collide before solving');
    const offsets = await page.evaluate(kind => {
      window.pairing.compose('pgs', kind);
      return ['pgs', kind].map(label => {
        const layer = document.querySelector('[data-fixture="' + label + '"]');
        const [x, y = 0] = layer.style.translate.split(' ').map(value => parseFloat(value));
        return [x, y];
      });
    }, second);
    assert.equal(await page.locator('[data-subtitle-collision]').count(), 0);
    if (second === 'frame') assert.deepEqual(offsets, [[0, 0], [0, 0]]);
    const composite = await read('both');
    const expected = new Map();
    for (const [slot, snapshot] of [primary, secondary].entries()) {
      const [dx, dy] = offsets[slot];
      assert.ok(Number.isInteger(dx) && Number.isInteger(dy));
      for (const [point, rgba] of snapshot) {
        const x = point % 320 + dx, y = Math.floor(point / 320) + dy;
        assert.ok(x >= 0 && x < 320 && y >= 0 && y < 180, 'Clipped subtitle');
        const pixel = y * 320 + x;
        assert.ok(!expected.has(pixel), 'Overlapping visible subtitle pixels');
        expected.set(pixel, rgba);
      }
    }
    assert.equal(composite.size, expected.size);
    for (const [pixel, rgba] of expected) assert.equal(composite.get(pixel), rgba, 'Changed colour at ' + pixel);
    t.diagnostic(JSON.stringify({ second, intersection, offsets, pixels: composite.size }));
    await page.evaluate(async kind => {
      window.pairing.compose();
      await window.pairing.disable(kind);
      await window.pairing.disable('pgs');
    }, second);
    assert.deepEqual(errors, []);
  });
}

test('paused ASS and PGS change display density without changing the viewport or playback time', { timeout: 45000 }, async t => {
  const viewport = { width: 320, height: 180 };
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  t.after(() => page.close());
  const cdp = await page.context().newCDPSession(page);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/pairing.html');
  const clock = await page.evaluate(async () => {
    await window.pairing.open();
    await window.pairing.seek(2);
    await window.pairing.enable('pgs');
    await window.pairing.enable('drawing');
    window.pairing.compose('pgs', 'drawing');
    return document.querySelector('video').currentTime;
  });
  const workers = new Set(page.workers());
  for (const density of [1, 2, 1.25, 1]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...viewport, mobile: false, deviceScaleFactor: density });
    const size = viewport.width * density + 'x' + viewport.height * density;
    try {
      await page.locator('[data-fixture="drawing"][data-ink-size="' + size + '"]').waitFor({ timeout: 6000 });
    } catch (reason) {
      t.diagnostic(JSON.stringify({ density, errors, state: await page.evaluate(() => ({
        ratio: devicePixelRatio, layers: Array.from(document.querySelectorAll('canvas'), node =>
          [node.dataset.fixture, node.dataset.inkSize, node.width, node.height, node.hidden, node.style.translate]),
      })) }));
      throw reason;
    }
    assert.deepEqual(await page.evaluate(() => {
      const video = document.querySelector('video');
      return [innerWidth, innerHeight, devicePixelRatio, video.currentTime, video.paused];
    }), [320, 180, density, clock, true]);
    await compareEmbeddedPair(t, page, 'display change', ['PGS', 'ASS'], false, cdp);
    // Reproduce a late worker repaint while an individual layer is being
    // examined at its original position, independent of screenshot timing.
    const [placed, isolated, restored] = await page.evaluate(async () => {
      const planes = [...document.querySelectorAll('canvas[data-subtitle-slot]')];
      const offsets = () => planes.map(node => node.style.translate);
      const before = offsets();
      const style = document.createElement('style');
      style.textContent = 'canvas[data-subtitle-slot] { translate: none !important }';
      document.head.append(style);
      try {
        window.pairing.invalidate();
        await Promise.resolve();
        const during = offsets();
        style.remove();
        window.pairing.invalidate();
        await Promise.resolve();
        return [before, during, offsets()];
      } finally { style.remove(); }
    });
    assert.equal(placed.length, 2);
    assert.notEqual(placed[0], placed[1]);
    assert.deepEqual(isolated, placed);
    assert.deepEqual(restored, placed);
    assert.equal(page.workers().length, workers.size);
    assert.ok(page.workers().every(worker => workers.has(worker)));
  }
  await page.evaluate(async () => {
    window.pairing.compose();
    await window.pairing.disable('drawing');
    await window.pairing.disable('pgs');
  });
  assert.deepEqual(errors, []);
});
