import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createMemoryBackend, createScopedStorage } from '../../packages/plugin-sdk/src/index.ts';
import { verifyUpstreamBooks } from './upstream-books.mjs';
import * as emby from '../../packages/plugins/source-emby/catalog.mjs';
import * as jellyfin from '../../packages/plugins/source-jellyfin/catalog.mjs';

const { SOURCE_KIND: kind, SOURCE_VERSION: version, SOURCE_ADDRESS: address, SOURCE_MEDIA: media } = process.env;
const plugins = { emby, jellyfin };
const title = 'The Observatory';

async function eventually(description, read) {
  const deadline = Date.now() + 120_000;
  do {
    const result = await read();
    if (result) return result;
    await delay(500);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + description);
}

test('upstream source respects playback authorization and persists supported sessions', { timeout: 330_000 }, async t => {
  assert.ok(Object.hasOwn(plugins, kind) && version && media, 'Expected a server kind, version and media directory');
  const root = new URL(address);
  assert.equal(root.hostname, '127.0.0.1', 'Provision only a disposable loopback server');
  if (kind === 'emby') root.pathname = '/emby/';
  const plugin = plugins[kind];
  const folder = join(media, title + ' (2026)');
  await mkdir(folder, { recursive: true });
  const file = join(folder, title + ' (2026).mp4');
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=96x64:r=1',
    '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '600', '-c:v', 'libx264', '-profile:v', 'baseline',
    '-c:a', 'aac', '-b:a', '16k', '-movflags', '+faststart', file]);
  await writeFile(join(folder, 'movie.nfo'), '<movie><title>' + title + '</title><year>2026</year><lockdata>true</lockdata></movie>');

  const info = await eventually('startup', async () => {
    try {
      const response = await fetch(new URL('System/Info/Public', root), { signal: AbortSignal.timeout(3000) });
      if (response.ok) {
        const info = await response.json();
        // Jellyfin's temporary setup listener uses a different response format before the API starts.
        if (typeof info.Version === 'string') return info;
      }
    } catch (error) {
      if (!(error instanceof TypeError || error.name === 'TimeoutError')) throw error;
    }
  });
  assert.ok(info.Version === version || info.Version?.startsWith(version + '.'), 'Unexpected server version ' + info.Version);
  t.diagnostic('Running the official ' + kind + ' server ' + info.Version);

  let token;
  const client = 'MediaBrowser Client="Integration fixture", Device="CI", DeviceId="' + randomUUID() + '", Version="1"';
  async function admin(path, method = 'GET', body) {
    const headers = { [kind === 'jellyfin' ? 'Authorization' : 'X-Emby-Authorization']: client + (token ? ', Token="' + token + '"' : '') };
    if (token) headers['X-Emby-Token'] = token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(new URL(path, root), { method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    assert.ok(response.ok, method + ' ' + path.split('?')[0] + ' returned HTTP ' + response.status);
    return response;
  }
  const username = 'Fixture admin', password = randomUUID();
  await admin('Startup/User');
  await admin('Startup/User', 'POST', { Name: username, Password: password });
  await admin('Startup/Complete', 'POST');
  const login = await (await admin('Users/AuthenticateByName', 'POST', { Username: username, Pw: password })).json();
  token = login.AccessToken;
  assert.ok(token);
  const guest = 'Library reader';
  await admin('Users/New', 'POST', { Name: guest });
  if (process.env.SOURCE_BOOKS) {
    await t.test('book ranges and reading state stay with the originating account', child => verifyUpstreamBooks(child, {
      kind, version, root, serverId: info.Id, plugin, admin, eventually, guest, directory: process.env.SOURCE_BOOKS,
      serverDirectory: process.env.SOURCE_SERVER_BOOKS,
    }));
  }
  await admin('Library/VirtualFolders?name=Movies&collectionType=movies&refreshLibrary=false', 'POST', {
    LibraryOptions: { PathInfos: [{ Path: '/media' }], EnableRealtimeMonitor: false, EnableInternetProviders: false,
      TypeOptions: [{ Type: 'Movie', MetadataFetchers: [], ImageFetchers: [] }] },
  });
  await admin('Library/Refresh', 'POST');
  await eventually('the indexed movie', async () => {
    const query = new URLSearchParams({ UserId: login.User.Id, Recursive: 'true', IncludeItemTypes: 'Movie', Fields: 'MediaSources' });
    const page = await (await admin('Items?' + query)).json();
    return page.Items.some(item => item.Name === title && item.MediaSources?.some(source => source.RunTimeTicks > 0));
  });

  const writes = [];
  let planDenied = false;
  const context = {
    appVersion: '1.0', locale: 'en-US', deviceId: randomUUID(),
    storage: createScopedStorage(createMemoryBackend(), 'source-' + kind, 'reader'),
    async fetch(input, options) {
      const url = new URL(input);
      assert.equal(url.origin, root.origin);
      const method = options.method ?? 'GET';
      const path = url.pathname.slice(root.pathname.length);
      if (method !== 'GET' && method !== 'HEAD') writes.push(path);
      const response = await fetch(url, options);
      if (!response.ok) t.diagnostic(method + ' ' + path + ' returned HTTP ' + response.status);
      if (path.endsWith('/PlaybackInfo') && response.ok) {
        const info = await response.clone().json();
        planDenied = info.ErrorCode === 'PlanLimitExceeded' && !info.MediaSources?.length;
      }
      return response;
    },
  };
  const initial = await plugin.connectSource({ address, username: guest, password: '' }, context);
  const reader = await plugin.restoreSource(context);
  t.after(() => reader.signOut());
  assert.equal(initial.userId, reader.userId);
  assert.notEqual(reader.userId, login.User.Id);
  const { entries, next } = await reader.browseMovies(title, 0);
  assert.equal(next, null);
  assert.deepEqual(entries.map(row => row.title), [title]);
  const { id } = entries[0];
  const movie = await reader.details(id);
  assert.equal(movie.position, 0);
  assert.ok(Math.abs(movie.duration - 600) < 1);
  let stream;
  try {
    stream = await reader.prepare(id, 0, plugin.playbackTypes);
  } catch (error) {
    if (kind !== 'emby' || version !== '4.11.0.24' || !planDenied) throw error;
    await t.test('server plan denial reaches the client without a media read or playback report', async () => {
      assert.equal(error.message, 'playback-limit');
      assert.deepEqual(writes, ['Users/AuthenticateByName', 'Items/' + id + '/PlaybackInfo']);
      assert.equal((await reader.details(id)).position, 0);
    });
    t.diagnostic('This Emby beta declined the disposable account. Authorized streaming requires an eligible server plan.');
    return;
  }
  assert.equal(stream.playMethod, 'DirectPlay');
  const url = new URL(stream.url);
  assert.equal(url.origin, root.origin);
  const range = await fetch(url, { headers: { Range: 'bytes=8-47' }, redirect: 'error' });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), (await readFile(file)).subarray(8, 48));
  await reader.update(stream.id, 'start', 0, false);
  await reader.update(stream.id, 'progress', 99, false);
  await reader.update(stream.id, 'stop', 135, true);
  try {
    await eventually('server-side resume', async () => (await reader.details(id)).position === 135);
  } catch (error) {
    const item = await (await admin('Users/' + reader.userId + '/Items/' + id)).json();
    t.diagnostic(JSON.stringify({ readerTicks: item.UserData?.PlaybackPositionTicks, item: item.Id,
      sources: item.MediaSources?.map(source => ({ id: source.Id, item: source.ItemId })) }));
    throw error;
  }
  const continuing = await reader.browseMovies('', 0, true);
  assert.deepEqual(continuing.entries.map(row => [row.id, row.position]), [[id, 135]]);
  const untouched = await (await admin('Users/' + login.User.Id + '/Items/' + id)).json();
  assert.equal(untouched.UserData.PlaybackPositionTicks, 0);
  assert.deepEqual(writes, ['Users/AuthenticateByName', 'Items/' + id + '/PlaybackInfo',
    'Sessions/Playing', 'Sessions/Playing/Progress', 'Sessions/Playing/Stopped']);
});
