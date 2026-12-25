import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { librarySettings } from '../browser/library-controls.mjs';
import { openPanel, closePanel } from '../browser/playback-controls.mjs';
import { untilClock } from './windows-playback-clock.mjs';

async function videoPages(directory) {
  const sources = new Map(), reads = [];
  for (const [width, height] of [[320, 180], [640, 360]]) {
    const file = join(directory, height + '.mp4');
    execFileSync(resolve('.test-input/native/install/bin/ffmpeg.exe'), ['-v', 'error', '-f', 'lavfi',
      '-i', 'testsrc2=size=' + width + 'x' + height + ':rate=12', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
      '-t', '60', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '12', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-movflags', '+faststart', file]);
    sources.set('/screening-queue/' + height + '.mp4', await readFile(file));
  }
  const server = createServer((request, response) => {
    const name = new URL(request.url, 'http://localhost').pathname;
    reads.push({ name, range: request.headers.range, auth: request.headers.authorization, origin: request.headers.origin });
    if (name === '/screening-queue/first.html' || name === '/screening-queue/second.html') {
      const title = name.includes('first') ? 'River journey' : 'Ocean crossing';
      return response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(
        '<!doctype html><title>' + title + '</title><video controls>' +
        '<source src="180.mp4" type="video/mp4" width="320" height="180" label="Low">' +
        '<source src="360.mp4" type="video/mp4" width="640" height="360" label="High">' +
        '<track src="tide.vtt" kind="subtitles" srclang="en" label="English"></video>');
    }
    if (name === '/screening-queue/tide.vtt') return response.writeHead(200, { 'Content-Type': 'text/vtt' })
      .end('WEBVTT\n\n00:00:00.000 --> 00:00:50.000\nThe tide rises\n');
    const data = sources.get(name);
    if (!data) return response.writeHead(404).end();
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
    const from = range ? Number(range[1]) : 0, to = Math.min(Number(range?.[2] || data.length - 1), data.length - 1);
    if (from > to) return response.writeHead(416, { 'Content-Range': 'bytes */' + data.length }).end();
    response.writeHead(range ? 206 : 200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes',
      'Content-Length': to - from + 1, ...(range && { 'Content-Range': 'bytes ' + from + '-' + to + '/' + data.length }) });
    response.end(data.subarray(from, to + 1));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { reads, root: 'http://127.0.0.1:' + server.address().port + '/screening-queue/', server };
}

async function decoded(page, width, height, paused, minimum = 2) {
  const snapshot = await untilClock(page, clock => clock.width === width && clock.height === height &&
    clock.time >= minimum && clock.paused === paused && clock.duration >= 59 && !clock.buffering, view => view.evaluate(async () => {
    const { invoke } = window.__TAURI_INTERNALS__;
    const { width, height } = await invoke('playback_statistics');
    const { time, duration, paused, buffering } = await invoke('playback_status');
    return { width, height, time, duration, paused, buffering };
  }));
  return snapshot.time;
}

async function stopVideo(page) {
  const stage = page.locator('.native-library-playback');
  await stage.hover({ position: { x: 120, y: 120 } });
  await page.locator('.native-library-playback:not(.inactive)').getByRole('button',
    { name: 'Stop playback', exact: true }).click();
}

export async function playNativePages(page, directory, relaunch) {
  const { reads, root, server } = await videoPages(directory);
  try {
    await librarySettings(page, 1).click();
    const plugin = checked => page.getByRole('switch', { name: 'yt-dlp', exact: true, checked });
    await plugin(false).click();
    await plugin(true).waitFor();
    await page.getByRole('button', { name: 'Add source', exact: true }).click();
    const login = page.locator('.server-login');
    await login.getByRole('button', { name: /^Source plugin/ }).click();
    await page.getByRole('option', { name: 'yt-dlp', exact: true }).click();
    await login.getByLabel('Allowed site or folder URL').fill(root);
    await login.getByLabel('First video page URL').fill(root + 'first.html');
    await login.locator('.login-options summary').click();
    await login.getByLabel('Server alias (optional)').fill('Screening room');
    await login.getByRole('button', { name: 'Add source', exact: true }).click();
    // The existing account has deliberately configured a resume-only merged home.
    await librarySettings(page, 2).click();
    await page.getByRole('button', { name: 'Active source All sources', exact: true }).click();
    await page.getByRole('option', { name: 'Screening room', exact: true }).click();
    await page.locator('.card-link').filter({ hasText: 'River journey' }).first().waitFor();
    await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).click();
    const query = page.getByRole('searchbox');
    await query.fill(root + '../private/second.html');
    await query.press('Enter');
    await page.getByText('This link cannot be opened by an enabled source.', { exact: true }).waitFor();
    await query.fill(root + 'second.html');
    await query.press('Enter');
    const open = page.locator('button.media-link-result');
    await open.waitFor();
    assert.equal(reads.some(row => row.name.endsWith('second.html')), false);
    await open.click();
    await page.getByRole('button', { name: 'Start playback', exact: true }).click();
    await decoded(page, 640, 360, false);
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    const before = await decoded(page, 640, 360, true);
    await openPanel(page, 'quality');
    const group = page.getByRole('group', { name: 'Quality' });
    await group.getByRole('button', { name: /360p/ }).click();
    await group.getByRole('option', { name: /180p/ }).click();
    // Replacing a direct file remounts the controls. Inspect the new decoder
    // before checking the selected rendition in its own drawer.
    const after = await decoded(page, 320, 180, true, before - 0.4);
    assert.ok(Math.abs(after - before) < 0.4, JSON.stringify({ before, after }));
    await openPanel(page, 'quality');
    await group.getByRole('button', { name: /180p/ }).waitFor();
    await closePanel(page);
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    const stopping = await decoded(page, 320, 180, false, after + 4);
    await stopVideo(page);
    await page.getByRole('button', { name: /Resume playback/i }).waitFor();
    const restored = await relaunch();
    page = restored;
    await restored.locator('.card-link').filter({ hasText: 'Ocean crossing' }).first().click();
    await restored.getByRole('button', { name: /Resume playback/i }).click();
    const resumed = await decoded(restored, 640, 360, false);
    assert.ok(Math.abs(resumed - stopping) < 1.5, JSON.stringify({ stopping, resumed }));
    await stopVideo(restored);
    for (const size of [360, 180]) assert.ok(reads.some(row => row.name.endsWith(size + '.mp4') && row.range));
    assert.ok(reads.some(row => row.name.endsWith('second.html')));
    assert.ok(reads.every(row => !row.auth && !row.origin && row.name.startsWith('/screening-queue/')));
    console.log('WebView2 opened a scoped page, switched the decoded resolution while paused and resumed from SQLite.');
  } catch (error) {
    await page.screenshot({ path: '.test-output/video-pages.png', mask: [page.locator('input')] }).catch(() => {});
    console.error('Video decoder', await page.evaluate(async () => {
      const { invoke } = window.__TAURI_INTERNALS__;
      const { time, duration, paused, buffering } = await invoke('playback_status');
      const { width, height } = await invoke('playback_statistics');
      return { width, height, time, duration, paused, buffering };
    }).catch(() => null));
    console.error('Video page reads', reads.map(row => [row.name, !!row.range]));
    throw error;
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
