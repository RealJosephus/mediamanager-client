import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import test from 'node:test';
import { connectCatalog, playbackTypes } from '../../packages/plugins/source-mediamanager/catalog.mjs';

interface RecordedRequest {
  method: string;
  url: URL;
  auth?: string;
  body?: Record<string, unknown>;
}

async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : undefined;
}

test('loads multi-version details with independent resume positions and negotiates the selected MediaSourceId', async t => {
  const userId = '1'.repeat(32);
  const token = '2'.repeat(32);
  const primaryId = 'a'.repeat(32);
  const alternateId = 'b'.repeat(32);
  const unbackedId = 'c'.repeat(32);
  const saved = new Map<string, number>([[primaryId, 0], [alternateId, 150000000]]);
  const requests: RecordedRequest[] = [];
  let sessionCount = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const body = await readJson(req);
    requests.push({ method: req.method ?? 'GET', url, auth: req.headers.authorization, body });
    const json = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/sub/Users/AuthenticateByName') {
      json(200, { User: { Id: userId, Name: 'Viewer' }, AccessToken: token });
      return;
    }
    if (!req.headers.authorization?.includes('Token="' + token + '"')) { json(401, {}); return; }
    if (url.pathname === `/sub/Users/${userId}/Items/${primaryId}`) {
      json(200, {
        Id: primaryId, Name: 'Twin Cuts', Type: 'Movie', ProductionYear: 2026, Overview: 'Two versions.',
        RunTimeTicks: 300000000,
        Chapters: [{ StartPositionTicks: 0, Name: 'Theatrical Open' }, { StartPositionTicks: 100000000, Name: 'Theatrical Mid' }],
        UserData: { PlaybackPositionTicks: saved.get(primaryId) ?? 0 },
        MediaSources: [
          { Id: alternateId, Name: 'Director Cut', RunTimeTicks: 400000000, Container: 'webm', Bitrate: 5000000 },
          { Id: primaryId, Name: 'Theatrical', RunTimeTicks: 300000000, Container: 'mp4', Bitrate: 4000000 },
          { Id: unbackedId, Name: 'Archive Copy', RunTimeTicks: 320000000, Container: 'mkv' },
        ],
      });
      return;
    }
    if (url.pathname === `/sub/Users/${userId}/Items/${alternateId}`) {
      json(200, {
        Id: alternateId, Name: 'Twin Cuts', Type: 'Movie', RunTimeTicks: 400000000,
        Chapters: [{ StartPositionTicks: 0, Name: 'Director Open' }, { StartPositionTicks: 250000000, Name: 'Director End' }],
        UserData: { PlaybackPositionTicks: saved.get(alternateId) ?? 0 },
      });
      return;
    }
    if (url.pathname === `/sub/Users/${userId}/Items/${unbackedId}`) {
      json(404, {});
      return;
    }
    if (url.pathname === `/sub/Items/${primaryId}/PlaybackInfo`) {
      const requested = String(body?.MediaSourceId ?? primaryId);
      const isAlt = requested === alternateId;
      json(200, {
        PlaySessionId: String(++sessionCount).padStart(32, 'e'),
        MediaSources: [{
          Id: requested, Container: isAlt ? 'webm' : 'mp4', SupportsDirectPlay: true,
          MediaStreams: [
            { Type: 'Video', Index: 0, Codec: isAlt ? 'vp8' : 'h264' },
            { Type: 'Audio', Index: 1, Codec: isAlt ? 'opus' : 'aac', IsDefault: true },
          ],
        }],
      });
      return;
    }
    if (url.pathname.startsWith('/sub/Sessions/Playing')) {
      if (url.pathname.endsWith('/Stopped')) saved.set(String(body?.MediaSourceId), Number(body?.PositionTicks ?? 0));
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === '/sub/Sessions/Logout') { res.writeHead(204).end(); return; }
    json(404, {});
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const catalog = await connectCatalog({
    address: `http://127.0.0.1:${address.port}/sub`,
    username: 'Viewer', password: '', deviceId: 'd'.repeat(32), version: '1',
  });
  try {
    const initial = await catalog.details(primaryId);
    assert.equal(initial.versionId, alternateId);
    assert.equal(initial.duration, 40);
    assert.equal(initial.position, 15);
    assert.deepEqual(initial.chapters, [{ start: 0, title: 'Director Open' }, { start: 25, title: 'Director End' }]);
    assert.equal(initial.versions.length, 3);
    assert.deepEqual(initial.versions.map(v => [v.id, v.name, v.duration, v.position]), [
      [alternateId, 'Director Cut', 40, 15],
      [primaryId, 'Theatrical', 30, 0],
      [unbackedId, 'Archive Copy', 32, 0],
    ]);

    const altStream = await catalog.prepare(primaryId, 15, playbackTypes, false, { mediaSourceId: alternateId });
    assert.equal(new URL(altStream.url).searchParams.get('MediaSourceId'), alternateId);
    await catalog.update(altStream.id, 'start', 15, false);
    await catalog.update(altStream.id, 'stop', 26, true);

    const theatrical = await catalog.details(primaryId, primaryId);
    assert.equal(theatrical.versionId, primaryId);
    assert.equal(theatrical.duration, 30);
    assert.equal(theatrical.position, 0);
    assert.deepEqual(theatrical.chapters, [{ start: 0, title: 'Theatrical Open' }, { start: 10, title: 'Theatrical Mid' }]);
    assert.equal(theatrical.versions[0]?.position, 26);

    const priStream = await catalog.prepare(primaryId, 0, playbackTypes, false, { mediaSourceId: primaryId });
    assert.equal(new URL(priStream.url).searchParams.get('MediaSourceId'), primaryId);
    await catalog.update(priStream.id, 'start', 0, false);
    await catalog.update(priStream.id, 'stop', 12, true);

    const refreshed = await catalog.details(primaryId, primaryId);
    assert.equal(refreshed.position, 12);
    assert.equal(refreshed.versions.find(v => v.id === alternateId)?.position, 26);

    const stops = requests.filter(r => r.url.pathname.endsWith('/Stopped'));
    assert.equal(stops.length, 2);
    assert.equal(stops[0]?.body?.ItemId, primaryId);
    assert.equal(stops[0]?.body?.MediaSourceId, alternateId);
    assert.equal(stops[1]?.body?.ItemId, primaryId);
    assert.equal(stops[1]?.body?.MediaSourceId, primaryId);
  } finally {
    await catalog.signOut();
  }
});
