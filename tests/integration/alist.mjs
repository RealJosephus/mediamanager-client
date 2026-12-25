import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { createPlayerServer } from '../../apps/web/serve.mjs';
import { mediaListing } from '../../packages/app-state/src/media-directory.ts';
import { createMemoryBackend, createScopedStorage } from '../../packages/plugin-sdk/src/index.ts';
import { portablePlugin } from '../../tools/portable-plugin.mjs';
import { closePanel, openPanel, chooseTrack, videoBack } from '../browser/playback-controls.mjs';
import { makeLibraryAudioFixture } from './library-audio-fixture.mjs';
import { presentationGraphics, writeBilingualVobSub } from '../subtitles/bitmap-fixture.mjs';

const serverRoot = process.env.MEDIAMANAGER_SERVER_ROOT;
const { startActualAList } = await import(pathToFileURL(join(serverRoot, 'tests/storage/helpers/actual-alist.ts')));
const program = await portablePlugin(join(process.cwd(), 'packages/plugins/source-alist/manifest.json'));
const provider = await import('data:text/javascript;base64,' + Buffer.from(program.code).toString('base64'));

async function library(service) {
  const account = join(service.media, 'Viewer #1');
  const media = join(account, 'Café');
  await mkdir(media, { recursive: true });
  const files = await makeLibraryAudioFixture(media);
  const base = files.movie.slice(0, -4);
  await writeFile(join(service.media, 'Outside the account.mp4'), 'unavailable');
  await writeFile(join(account, 'Outside the configured folder.mp4'), 'unavailable');
  const english = join(service.root, 'english.sup'), french = join(service.root, 'french.sup');
  await writeFile(english, presentationGraphics());
  await writeFile(french, presentationGraphics({ x: 120, y: 120 }));
  await writeBilingualVobSub(english, french, base + '.dvd.idx', base + '.dvd.sub');
  await writeFile(base + '.en.srt', '1\n00:00:00,000 --> 00:00:29,900\nThe selected file\n\n');
  const one = '<d p="0,5,25,16711680,0,0,user,1">FIRST COMMENT</d>';
  const two = '<d p="3,5,25,16711680,0,0,user,2">SECOND COMMENT</d>';
  await writeFile(base + '.a.xml', '<i>' + one + '</i>');
  await writeFile(base + '.b.xml', '<i>' + one + two + '</i>');
  const credentials = { username: 'viewer', password: randomBytes(20).toString('hex') };
  await service.api('admin/user/create', { ...credentials, role: 0, base_path: '/Synthetic/Viewer #1' });
  return { files, directory: basename(dirname(files.movie)), values: { address: service.baseUrl + '/', ...credentials, root: '/Café' } };
}

async function verifyFiles({ files, directory, values }) {
  const context = { deviceId: 'original', appVersion: '1', locale: 'en-US', address: values.address,
    storage: createScopedStorage(createMemoryBackend(), program.manifest.id, 'viewer') };
  const client = await provider.connectSource(values, context);
  try {
    const top = await client.listDirectory('/');
    assert.deepEqual(top.map(entry => entry.name), [directory]);
    const path = top[0].path;
    const selection = mediaListing(path, await client.listDirectory(path)).find(row => row.video).video;
    const id = await client.selectVfsVideo(selection);
    const detail = await client.details(id);
    assert.deepEqual(detail.danmakuSidecars.map(entry => entry.name.slice(-6)), ['.a.xml', '.b.xml']);
    assert.match(await client.readDanmakuSidecar(detail.danmakuSidecars[1].id), /SECOND COMMENT/);
    const stream = await client.prepare(id, 0, [], true, { mediaSourceId: detail.versionId, supportsExternalAudio: true });
    const tracks = stream.externalSubtitles;
    assert.deepEqual(tracks.map(track => track.language), ['en', 'fr', 'en']);
    const main = { url: stream.url, format: 'movie' };
    const seen = new Set();
    for (const { url, format } of [main, ...stream.decoderTracks.audioFiles]) {
      const link = new URL(url);
      assert.equal(link.origin, new URL(values.address).origin);
      assert.equal(decodeURIComponent(link.pathname), '/d/Synthetic/Viewer #1/Café/' + directory + '/' + basename(files[format]));
      assert.deepEqual([...link.searchParams.keys()], ['sign']);
      const signature = link.searchParams.get('sign');
      assert.ok(signature && !seen.has(signature));
      seen.add(signature);
      const response = await fetch(url, { headers: { Range: 'bytes=8-47' }, redirect: 'error' });
      assert.equal(response.status, 206);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), (await readFile(files[format])).subarray(8, 48));
    }
    assert.equal(seen.size, 4);
    await client.update(stream.id, 'start', 0, false);
    await client.update(stream.id, 'stop', 5.5, true);
    assert.equal((await client.details(id)).position, 5.5);
  } finally { await client.dispose(); }
}

async function audible(page, hz) {
  await page.waitForFunction(wanted => {
    const frequencies = [];
    for (const player of window.AVPlayer?.Instances ?? []) {
      const output = player.getAudioOutputNode();
      if (!output) continue;
      if (!output.levelsProbe) {
        const node = output.levelsProbe = output.context.createAnalyser();
        node.fftSize = 4096;
        node.smoothingTimeConstant = 0;
        output.connect(node);
      }
      const node = output.levelsProbe;
      const bins = new Float32Array(node.frequencyBinCount);
      node.getFloatFrequencyData(bins);
      const peak = Math.max(...bins);
      if (peak > -55) frequencies.push(bins.indexOf(peak) * node.context.sampleRate / node.fftSize);
    }
    return frequencies.length === 1 && Math.abs(frequencies[0] - wanted) < 20;
  }, hz, { timeout: 12000 });
}

async function caption(page, x) {
  await page.waitForFunction(left => {
    const image = document.querySelector('.bitmap-subtitles canvas');
    if (!image || image.hidden || Math.abs(parseFloat(image.style.left) - left * 100 / 720) > 1) return false;
    const pixel = image.getContext('2d').getImageData(image.width / 2, image.height / 2, 1, 1).data;
    return [...pixel].every(channel => channel > 210);
  }, x, { timeout: 12000 });
}

test('the installed player signs in, plays direct companions and restores progress against an actual AList drive',
  { timeout: 180000 }, async t => {
  const player = await createPlayerServer();
  let browser, service;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      player.closeAllConnections();
      player.close();
      await service?.stop();
    }
  });
  player.listen(0, '127.0.0.1');
  await once(player, 'listening');
  const webOrigin = 'http://127.0.0.1:' + player.address().port;
  service = await startActualAList({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES, webOrigin });
  const input = await library(service);
  await verifyFiles(input);
  t.diagnostic('Authenticated non-admin paths, independent signatures, original HTTP ranges and provider resume verified');
  const { directory, values } = input;
  browser = await chromium.launch();
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1360, height: 900 } });
  page.setDefaultTimeout(15000);
  const errors = [], downloads = [], calls = [];
  const responses = [];
  page.on('response', response => {
    const url = new URL(response.url());
    if (url.origin === service.baseUrl && url.pathname.startsWith('/d/')) {
      responses.push([url.pathname.split('.').pop(), response.status(), response.headers()['content-range']]);
    } else if (url.origin === webOrigin && url.pathname.startsWith('/engine/')) {
      responses.push([url.pathname.split('/').pop(), response.status()]);
    }
  });
  page.on('pageerror', error => errors.push(error.name));
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin !== service.baseUrl) return;
    if (url.pathname.startsWith('/api/')) calls.push(url.pathname);
    if (!url.pathname.startsWith('/d/')) return;
    const name = decodeURIComponent(url.pathname.split('/').pop());
    if (request.headers().authorization || !url.searchParams.get('sign') || url.searchParams.size !== 1)
      errors.push('Incorrect download authorization');
    downloads.push(name);
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const rows = page.locator('.server-files .file-rows');
  const film = rows.getByRole('button').filter({ hasText: basename(input.files.movie) });
  const navigate = async () => {
    await button('Server files').first().click();
    await rows.getByRole('button').filter({ hasText: directory }).click();
    await film.waitFor();
    assert.equal(await rows.getByText(/^Outside the/).count(), 0);
  };
  try {
    await page.goto(webOrigin);
    await button('Media library').click();
    await button('Plugins').click();
    const plugin = page.getByRole('switch', { name: 'AList', exact: true });
    assert.equal(await plugin.getAttribute('aria-checked'), 'false');
    await plugin.click();
    await page.getByRole('switch', { name: 'AList', checked: true }).waitFor();
    await page.getByRole('dialog').getByRole('button', { name: 'Back', exact: true }).click();
    await button(/^Source plugin/).click();
    await page.getByRole('option', { name: 'AList', exact: true }).click();
    for (const [label, value] of [['Server URL', values.address], ['Username', values.username],
      ['Password', values.password], ['Starting folder', values.root]]) {
      await page.getByLabel(label, { exact: true }).fill(value);
    }
    await button('Sign in').click();
    await navigate();
    const search = page.getByLabel('Search this folder', { exact: true });
    await search.fill('dvd.idx');
    await search.press('Enter');
    await film.getByText(/\.dvd\.idx$/).waitFor();
    await film.click();
    await button('Start playback').click();
    await button('Pause').waitFor();
    assert.ok(!downloads.some(name => /\.(?:mka|sub|xml)$/.test(name)));
    await button('Pause').click();
    await openPanel(page, 'tracks');
    const subtitles = page.getByRole('group', { name: 'Subtitles' });
    await chooseTrack(subtitles, /\.dvd\.idx.*English/);
    await caption(page, 300);
    await closePanel(page);
    const seek = page.getByRole('slider', { name: 'Seek', exact: true });
    const bounds = await seek.boundingBox();
    await seek.click({ position: { x: bounds.width * 4.5 / 30, y: bounds.height / 2 } });
    await openPanel(page, 'tracks');
    const before = downloads.filter(name => name.endsWith('.sub')).length;
    assert.ok(before > 0);
    await chooseTrack(subtitles, /Commentaire/);
    await caption(page, 120);
    assert.equal(downloads.filter(name => name.endsWith('.sub')).length, before);
    await chooseTrack(subtitles, /\.en\.srt/);
    // The original file runs on the software surface so that the decoder can discover its own tracks.
    await page.locator('.text-subtitle-overlay').filter({ hasText: /^The selected file$/ }).waitFor();
    await page.locator('.bitmap-subtitles canvas:visible').waitFor({ state: 'hidden' });
    await closePanel(page);
    await openPanel(page, 'comments');
    await page.getByRole('switch', { name: 'Show danmaku' }).click();
    await button(/^Comment file/).click();
    await page.getByRole('option', { name: /\.b\.xml$/ }).click();
    await page.getByText('2 comments', { exact: true }).waitFor();
    assert.ok(!downloads.some(name => name.endsWith('.a.xml')));
    await closePanel(page);
    t.diagnostic('Both VobSub languages painted, SRT active and requested XML loaded');
    await button('Play').click();
    const audio = page.getByRole('group', { name: 'Audio tracks' });
    for (const [track, hz] of [[/\.eng\.mka/, 480], [/Commentary/, 960], [/\.fra\.flac/, 660], [/\.deu\.dts/, 1200]]) {
      await openPanel(page, 'tracks');
      await chooseTrack(audio, track);
      await audible(page, hz);
    }
    await openPanel(page, 'tracks');
    await audio.getByRole('button', { expanded: false }).click();
    await audio.getByRole('option').filter({ hasNotText: /\.(?:mka|flac|dts)\b/i }).click();
    await audible(page, 330);
    await closePanel(page);
    await page.waitForFunction(() => window.AVPlayer?.Instances.some(player =>
      Number(player.currentTime) > 5000 && player.getStats().videoFrameRenderCount > 0));
    await videoBack(page).click();
    await page.waitForSelector('button.start:enabled');
    await page.keyboard.press('Escape');
    await film.and(page.locator(':focus')).waitFor();
    assert.equal(await search.inputValue(), 'dvd.idx');
    await page.reload();
    await navigate();
    await film.click();
    await button(/^Resume/).first().waitFor();
    assert.equal(calls.filter(path => path === '/api/auth/login/hash').length, 1);
    assert.deepEqual(errors, []);
  } catch (error) {
    t.diagnostic(JSON.stringify({ errors, calls, downloads, responses, alerts: await page.getByRole('alert').allTextContents(),
      captions: await page.locator('.text-subtitle-overlay, .ASS-dialogue').allTextContents(),
      engines: await page.evaluate(() => window.AVPlayer?.Instances.map(p => [Number(p.currentTime), p.status])),
      headings: await page.getByRole('heading').allTextContents(), options: await page.getByRole('option').allTextContents() }));
    throw error;
  }
});
