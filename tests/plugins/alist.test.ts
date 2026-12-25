import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMemoryBackend, createScopedStorage, type SourceFetch, type SourceSession } from '../../packages/plugin-sdk/src/index.ts';
import { validDecoderTracks, sameDecoderFiles } from '../../packages/host-core/src/decoder-tracks.ts';
import { providerAccess } from '../../packages/host-core/src/source-runtime.ts';
import { mediaListing } from '../../packages/app-state/src/media-directory.ts';
import { portablePlugin } from '../../tools/portable-plugin.mjs';

const path = fileURLToPath(new URL('../../packages/plugins/source-alist/manifest.json', import.meta.url));
const program = await portablePlugin(path);
const packed = await import('data:text/javascript;base64,' + Buffer.from(program.code).toString('base64'));
const address = 'https://media.test/box/';
const values = { address, username: 'Alice', password: 'not persisted', otp: 'one-use', root: '/My Files', folderPassword: 'directory' };
const film = 'Blue #4%?';
const directory = '/Café';
function fixture() {
  const scope = providerAccess(program.manifest, values);
  const storage = createScopedStorage(createMemoryBackend(), program.manifest.id, 'connection');
  const state = { base: '/People/Alice', variable: '2026-01-03T00:00:00Z', until: Math.floor(Date.now() / 1000) + 3600,
    guest: false, loggedOut: false, fail: '', paths: [] as string[], calls: [] as string[], rows: 0 };
  const fetch: SourceFetch = async (input, init = {}) => {
    const url = new URL(String(input)), headers = new Headers(init.headers);
    assert.ok(scope.authorize(url, headers));
    assert.equal(init.redirect, 'error');
    const api = url.pathname.slice('/box/api/'.length);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const ok = (data?: unknown) => Response.json({ code: 200, data });
    if (url.pathname.startsWith('/box/d/')) {
      assert.equal(headers.has('Authorization'), false);
      assert.ok(url.searchParams.get('sign'));
      const file = decodeURIComponent(url.pathname.slice('/box/d/People/Alice/My%20Files/Caf%C3%A9/'.length));
      state.paths.push(file);
      if (file.endsWith('.idx')) return new Response('id: en, index: 0\nid: fr, index: 2\nalt: Principal\ntimestamp: 00:01:00:000, filepos: 000000000\n'
        + 'id: de, index: 7\ntimestamp: 00:00:01:000, filepos: 000000111');
      if (file.endsWith('.xml')) return new Response('<i>' + file + '</i>');
      throw Error('A media payload was fetched before selection');
    }
    state.calls.push(api);
    if (api === state.fail) return Response.json({ code: 403, message: 'do not expose private paths' });
    if (api === 'auth/login/hash') {
      assert.equal(headers.has('Authorization'), false);
      assert.deepEqual(body, { username: values.username, otp_code: values.otp, password: createHash('sha256')
        .update(values.password + '-https://github.com/alist-org/alist').digest('hex') });
      return ok({ token: 'private-token' });
    }
    assert.equal(headers.get('Authorization'), 'private-token');
    if (api === 'me') return ok({ username: values.username, id: 8, role: state.guest ? 1 : 0, disabled: false, base_path: state.base });
    if (api === 'auth/logout') { state.loggedOut = true; return ok(); }
    assert.equal(api, 'fs/list');
    assert.equal(body.password, values.folderPassword);
    assert.equal(body.refresh, false);
    if (body.path === values.root) return ok({ total: 1, content: [{ name: 'Café', size: -1, is_dir: true }] });
    assert.equal(body.path, values.root + directory);
    const content = [...Array.from({ length: 255 }, (_, index) => 'Info ' + index + '.txt'),
      ...['mkv', 'fr.flac', 'score.mka', 'zh-HK.forced.srt', 'dvd.idx', 'dvd.sub', 'a.xml', 'b.xml', 'jpg'].map(suffix => film + '.' + suffix)];
    const start = (body.page - 1) * body.per_page;
    state.rows++;
    return ok({ total: content.length, content: content.slice(start, start + body.per_page).map((name, i) => ({
      name, is_dir: false, size: 300, modified: name.endsWith('.flac') ? state.variable : '2025-01-01T00:00:00Z',
      sign: 'file_' + (start + i) + '=:' + state.until, thumb: 'https://private.invalid/', raw_url: 'private-token',
    })) });
  };
  const context = { storage, fetch, address, deviceId: 'player', appVersion: '1', locale: 'en-US' };
  async function connect(): Promise<SourceSession> { return packed.connectSource(values, context); }
  async function restore(): Promise<SourceSession> { return packed.restoreSource(context); }
  return { connect, restore, state, storage };
}

async function select(session: SourceSession) {
  const rows = await session.listDirectory!(directory);
  assert.doesNotMatch(JSON.stringify(rows), /private|sign=|file_\d|directory/);
  const selection = mediaListing(directory, rows).find(entry => entry.video)!.video!;
  const id = await session.selectVfsVideo!(selection);
  return session.details!(id);
}

test('standalone source reauthorizes paged direct files under the account root, including both signed DVD resources', async () => {
  const { connect, state, storage } = fixture();
  const session = await connect();
  assert.equal(program.manifest.defaultEnabled, false);
  assert.equal(session.username, values.username);
  assert.doesNotMatch((await storage.get('session'))!, /not persisted|one-use/);
  assert.equal((await session.listDirectory!('/'))[0]!.path, directory);
  const detail = await select(session);
  assert.equal(state.rows, 2);
  assert.equal(detail.title, film);
  assert.ok(detail.posterUrl?.includes('/box/d/People/Alice/My%20Files/Caf%C3%A9/Blue%20%234%25%3F.jpg?sign='));
  assert.deepEqual(state.paths, [film + '.dvd.idx']);
  assert.deepEqual(detail.danmakuSidecars?.map(({ name }) => name), [film + '.a.xml', film + '.b.xml']);
  const xml = await session.readDanmakuSidecar!(detail.danmakuSidecars![1]!.id);
  assert.equal(xml, '<i>' + film + '.b.xml</i>');
  await assert.rejects(session.readDanmakuSidecar!(detail.id + '.' + detail.versionId + '.8'), /forbidden/);
  const stream = await session.prepare!(detail.id, 0, [], true, { mediaSourceId: detail.versionId, supportsExternalAudio: true });
  assert.ok(validDecoderTracks(stream));
  assert.equal(stream.expiresAtMs, state.until * 1000);
  assert.equal(stream.mediaSourceId, detail.versionId);
  assert.doesNotMatch(JSON.stringify(stream), /private|directory|raw_url|one-use/);
  assert.deepEqual(stream.decoderTracks?.audioFiles.map(file => file.format), ['flac', 'mka']);
  assert.deepEqual(stream.externalSubtitles.map(entry => [entry.language, entry.vobSub?.track, entry.isForced]),
    [['fr', 0, false], ['de', 1, false], ['zh-HK', undefined, true]]);
  assert.notEqual(new URL(stream.externalSubtitles[0]!.url).search, new URL(stream.externalSubtitles[0]!.vobSub!.url).search);
  await assert.rejects(session.refreshStream!(stream.id), /request/);
  state.until += 1200;
  const next = await session.refreshStream!(stream.id);
  assert.ok(sameDecoderFiles(stream, next));
  assert.equal(stream.id, next.id);
  assert.notEqual(stream.externalSubtitles[1]!.vobSub!.url, next.externalSubtitles[1]!.vobSub!.url);
  assert.notEqual(stream.url, next.url);
  await session.update!(stream.id, 'stop', 0, true);
  await assert.rejects(session.refreshStream!(stream.id), /request/);
  state.variable = '2026-01-04T00:00:00Z';
  await assert.rejects(session.prepare!(detail.id, 0, [], true), /configuration-changed/);
  state.base = '/Changed';
  await assert.rejects(session.listDirectory!('/'), /unauthorized/);
  await session.signOut();
  assert.equal(state.loggedOut, true);
  assert.deepEqual(await storage.listKeys(), []);
});

test('a failed connection revokes its new token without logging out a previously saved session', async () => {
  for (const step of ['me', 'fs/list']) {
    const { state, connect, storage } = fixture();
    state.fail = step;
    await assert.rejects(connect(), /^Error: forbidden$/);
    assert.equal(state.loggedOut, true);
    assert.deepEqual(await storage.listKeys(), []);
  }
  const { state, connect, restore, storage } = fixture();
  await (await connect()).dispose!();
  state.fail = 'fs/list';
  await assert.rejects(restore(), /^Error: forbidden$/);
  assert.equal(state.loggedOut, false);
  assert.deepEqual(await storage.listKeys(), ['session']);
  state.fail = '';
  await (await restore()).signOut();
  assert.equal(state.loggedOut, true);
});

test('restore rechecks identity, persists only started occurrences and clears a completed resume point', async () => {
  const { connect, restore, state, storage } = fixture();
  const session = await connect();
  const detail = await select(session);
  state.until = 0;
  const stream = await session.prepare!(detail.id, 0, [], true);
  assert.equal(stream.expiresAtMs, undefined);
  assert.deepEqual(stream.decoderTracks?.audioFiles, []);
  await session.update!(stream.id, 'start', 0, false);
  await session.update!(stream.id, 'progress', 20, false, undefined, false, 85.25);
  await session.update!(stream.id, 'stop', 25.75, true, undefined, false, Infinity);
  const failed = await session.prepare!(detail.id, 0, [], true);
  await session.update!(failed.id, 'stop', 0, true);
  await session.dispose!();
  const again = await restore();
  assert.equal(state.calls.filter(path => path === 'auth/login/hash').length, 1);
  const resumed = await select(again);
  assert.equal(resumed.versionId, detail.versionId);
  assert.equal(resumed.position, 25.75);
  assert.equal(resumed.duration, 85.25);
  assert.equal(resumed.versions[0]?.duration, 85.25);
  const playing = await again.prepare!(resumed.id, resumed.position, [], true);
  await again.update!(playing.id, 'start', 25.75, false);
  await again.update!(playing.id, 'stop', 85, true, undefined, true);
  const finished = await again.details!(resumed.id);
  assert.deepEqual([finished.played, finished.duration, finished.position], [true, 85, 0]);
  await again.setPlayed!(resumed.id, false);
  assert.equal((await again.details!(resumed.id)).played, false);
  await again.dispose!();
  state.guest = true;
  await assert.rejects(restore(), /unauthorized/);
  state.guest = false;
  state.base = '/Other';
  await assert.rejects(restore(), /unauthorized/);
  state.base = '/People/Alice';
  state.fail = 'fs/list';
  await assert.rejects(restore(), /^Error: forbidden$/);
  await storage.delete('session');
  await assert.rejects(restore(), /unauthorized/);
});
