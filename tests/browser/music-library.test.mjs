import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';

function wave(seconds) {
  const rate = 8000, samples = Math.round(rate * seconds), data = Buffer.alloc(44 + samples * 2);
  data.write('RIFF'); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28); data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34); data.write('data', 36); data.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(1000 * Math.sin(i * 2 * Math.PI * 220 / rate)), 44 + i * 2);
  return data;
}

test('browses an artist and a multi-disc release, plays audio, and advances to the next queue entry', { timeout: 60_000 }, async t => {
  const [user, artist, album, intro, main] = [1, 2, 3, 4, 5].map(i => String(i).repeat(32));
  const token = 'music-test-token', files = new Map([[intro, wave(0.7)], [main, wave(20)]]);
  const reports = [], reads = [], opened = [], discReads = [];
  let serial = 0;
  const server = await createServer({ root: fileURLToPath(new URL('../../apps/web', import.meta.url)), logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }, plugins: [{
      name: 'music-source-fixture',
      configureServer(vite) {
        vite.middlewares.use('/music-source', async (req, res) => {
          const url = new URL(req.url, 'http://localhost'), path = url.pathname, params = url.searchParams;
          const json = (body, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
          if (path === '/Users/AuthenticateByName') return json({ User: { Id: user, Name: 'Listener' }, AccessToken: token, ServerId: 'music-server' });
          const song = /^\/Audio\/(\d+)\/stream$/.exec(path)?.[1];
          if (files.has(song) && params.get('ApiKey') === token && params.get('Static') === 'true') {
            const file = files.get(song);
            if (req.method === 'HEAD') return res.writeHead(200, { 'Content-Type': 'audio/wav' }).end();
            reads.push(song);
            const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
            const start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), file.length - 1) : file.length - 1;
            if (start > end) return res.writeHead(416).end();
            return res.writeHead(range ? 206 : 200, { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
              ...(range && { 'Content-Range': `bytes ${start}-${end}/${file.length}` }) }).end(file.subarray(start, end + 1));
          }
          if (!req.headers.authorization?.includes('Token="' + token + '"')) return json({}, 401);
          if (path === '/Artists') return json({ Items: [{ Id: artist, Type: 'MusicArtist', Name: 'The Quartet' }], TotalRecordCount: 1 });
          if (path === '/Users/' + user + '/Items') {
            if (params.get('IncludeItemTypes') === 'MusicAlbum' && params.get('ArtistIds') === artist) {
              return json({ Items: [{ Id: album, Type: 'MusicAlbum', Name: 'Two Sides', AlbumArtist: 'The Quartet' }], TotalRecordCount: 1 });
            }
            if (params.get('IncludeItemTypes') === 'Audio' && params.get('ParentId') === album) {
              discReads.push(params.get('StartIndex'));
              return json({ Items: [
                { Id: main, Type: 'Audio', Name: 'Finale', IndexNumber: 1, ParentIndexNumber: 2, RunTimeTicks: 200_000_000 },
                { Id: intro, Type: 'Audio', Name: 'Prelude', IndexNumber: 1, ParentIndexNumber: 1, RunTimeTicks: 7_000_000 },
              ], TotalRecordCount: 2 });
            }
            return json({ Items: [], TotalRecordCount: 0 });
          }
          const id = /^\/Items\/(\d+)\/PlaybackInfo$/.exec(path)?.[1];
          if (files.has(id)) {
            opened.push(id);
            return json({ PlaySessionId: String(++serial).padStart(32, 'f'), MediaSources: [{ Id: id, Container: 'wav',
              SupportsDirectPlay: true, MediaStreams: [{ Type: 'Audio', Index: 0, Codec: 'pcm_s16le' }] }] });
          }
          if (path.startsWith('/Sessions/Playing')) {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            reports.push({ path, ...JSON.parse(Buffer.concat(chunks).toString()) });
            return res.writeHead(204).end();
          }
          return json({}, 404);
        });
      },
    }] });
  let browser;
  t.after(async () => { await browser?.close(); await server.close(); });
  await server.listen();
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
  browser = await chromium.launch();
  const page = await browser.newPage();
  page.on('pageerror', error => t.diagnostic(error.message));
  page.setDefaultTimeout(12_000);
  await page.goto(origin);
  const button = name => page.getByRole('button', { name, exact: true });
  await button('Media library').click();
  await page.getByLabel('Server URL').fill(origin + '/music-source');
  await page.getByLabel('Username').fill('Listener');
  await button('Sign in').click();
  await button('Music').click();
  await button('The Quartet').click();
  await page.getByRole('button', { name: /Two Sides/ }).click();
  await page.getByRole('heading', { name: 'Disc 2', exact: true }).waitFor();
  await button('Discs All discs').click();
  await page.getByRole('option', { name: 'Disc 2' }).click();
  assert.equal(await page.getByText('Prelude', { exact: true }).count(), 0);
  await button('Add disc to queue').click();
  await button('Add disc to queue').click();
  await button('Queue (2)').click();
  assert.equal(await page.getByText('Finale', { exact: true }).count(), 2);
  assert.equal(await button('Remove from queue').count(), 2, await page.locator('.music-library').innerText());
  await button('Remove from queue').first().click();
  await button('Artists').click();
  await button('The Quartet').click();
  await page.getByRole('button', { name: /Two Sides/ }).click();
  await button('Play album').click();
  await page.waitForFunction(() => document.querySelector('.music-player strong')?.textContent === 'Finale'
    && document.querySelector('audio')?.currentTime > 0);
  await button('Pause').click();
  await button('Queue (2)').click();
  await button('Stop playback').click();
  await page.locator('.music-player').waitFor({ state: 'detached' });
  await t.waitFor(() => reports.filter(event => event.path === '/Sessions/Playing/Stopped').length === 2);
  assert.deepEqual(opened, [intro, main]);
  assert.deepEqual([...new Set(reads)], [intro, main]);
  assert.deepEqual(discReads, ['0', '0']);
  const stops = reports.filter(event => event.path === '/Sessions/Playing/Stopped');
  assert.deepEqual(stops.map(event => event.ItemId), [intro, main]);
  assert.equal(stops[0].PositionTicks, 7_000_000);
  assert.ok(reports.some(event => event.path === '/Sessions/Playing/Progress' && event.ItemId === main && event.IsPaused));
});
