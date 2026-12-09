import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const [moviePath, output] = process.argv.slice(2);
assert.ok(moviePath && output);
const video = await readFile(moviePath);
await mkdir(output, { recursive: true });
const log = join(output, 'requests.jsonl');
await writeFile(log, '');
const userId = '1'.repeat(32), movieId = '2'.repeat(32), playSessionId = '3'.repeat(32);
const token = 'tv-fixture-token', title = 'Network television';
let position = 32 * 10_000_000;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (!url.pathname.startsWith('/library/')) return res.writeHead(404).end();
  const path = url.pathname.substring('/library/'.length);
  const parts = [];
  for await (const part of req) parts.push(part);
  const body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined;
  const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  const record = (data = {}) => appendFileSync(log, JSON.stringify({ path, method: req.method, ...data }) + '\n');
  if (path === 'Users/AuthenticateByName') {
    if (body?.Username !== 'viewer' || body.Pw !== 'tv-fixture-password') return json(401, {});
    record();
    return json(200, { User: { Id: userId, Name: 'viewer' }, AccessToken: token, ServerId: 'native-tv-library' });
  }
  if (path === `Videos/${movieId}/stream` && url.searchParams.get('ApiKey') === token) {
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), video.length - 1) : video.length - 1;
    if (start > end) return res.writeHead(416, { 'Content-Range': `bytes */${video.length}` }).end();
    if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${video.length}`);
    record({ range: req.headers.range });
    return res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes',
      'Content-Length': end + 1 - start, 'X-Stream-Strip-Mode': 'server' }).end(req.method === 'HEAD' ? undefined : video.subarray(start, end + 1));
  }
  if (!req.headers.authorization?.includes(`Token="${token}"`)) return json(401, {});
  const movie = { Id: movieId, Type: 'Movie', Name: title, ProductionYear: 2020, RunTimeTicks: 60 * 10_000_000,
    ProviderIds: { Tmdb: '221' }, UserData: { Played: false, IsFavorite: false, PlaybackPositionTicks: position } };
  if (path === `Users/${userId}/Items`) { record(); return json(200, { Items: [movie], TotalRecordCount: 1 }); }
  if (path === `Users/${userId}/Items/${movieId}`) { record(); return json(200, movie); }
  if (path === `Items/${movieId}/PlaybackInfo`) {
    const profiles = body?.DeviceProfile?.DirectPlayProfiles;
    if (!profiles?.some(profile => profile.Container.includes('mkv') && profile.VideoCodec.split(',').includes('ffv1'))) return json(400, {});
    record({ position: body.StartTimeTicks });
    return json(200, { MediaManagerStreamDeliveryVersion: 1, PlaySessionId: playSessionId, MediaSources: [{
      Id: movieId, Container: 'mkv', SupportsDirectPlay: true, MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' },
        { Type: 'Audio', Index: 1, Codec: 'aac' }, { Type: 'Audio', Index: 2, Codec: 'aac' },
        { Type: 'Subtitle', Index: 3, Codec: 'ass' }, { Type: 'Subtitle', Index: 4, Codec: 'ass' }],
    }] });
  }
  if (path.startsWith('Sessions/Playing')) {
    if (body?.PlaySessionId !== playSessionId || body?.MediaSourceId !== movieId) return json(400, {});
    record({ position: body.PositionTicks });
    if (path.endsWith('/Stopped')) position = body.PositionTicks;
    return res.writeHead(204).end();
  }
  return json(404, {});
});
server.on('upgrade', (_req, socket) => socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
await writeFile(join(output, 'port'), String(server.address().port));
