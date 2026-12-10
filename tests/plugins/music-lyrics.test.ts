import assert from 'node:assert/strict';
import test from 'node:test';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import type { SourcePlugin } from '../../packages/plugin-sdk/src/index.ts';
import { connectSource as emby } from '../../packages/plugins/source-emby/catalog.mjs';
import { connectSource as jellyfin } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import { connectSource as mediamanager } from '../../packages/plugins/source-mediamanager/catalog.mjs';

for (const [name, connect] of Object.entries({ mediamanager, jellyfin, emby })) {
  test(name + ' reads lyrics for the owning account and edition, including when a different account is selected', async () => {
    const plugin: SourcePlugin = { manifest: { id: 'source-' + name, slot: 'source', version: '1', name, sourceCapabilities: ['music'] }, connect };
    const root = name === 'emby' ? '/base/emby/' : '/base/';
    const address = 'https://library.example/base', song = '1'.repeat(32), edition = '2'.repeat(32);
    const user = (account: string) => (account === 'alice' ? 'a' : 'b').repeat(32);
    const served: string[] = [];
    let status = 200, hold = false;
    const requested = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const hub = createLibraryHub([plugin], '1', { fetchSource: () => async (input, init) => {
      const url = new URL(String(input)), path = url.pathname.slice(root.length);
      assert.equal(url.origin, 'https://library.example');
      assert.ok(url.pathname.startsWith(root));
      if (path === 'Users/AuthenticateByName') {
        const account = JSON.parse(String(init?.body)).Username;
        return Response.json({ User: { Id: user(account), Name: account }, AccessToken: 'lyrics-' + account, ServerId: 'one-server' });
      }
      const headers = new Headers(init?.headers);
      const auth = headers.get(name === 'emby' ? 'x-emby-authorization' : 'authorization');
      const account = /Token="lyrics-(alice|bob)"/.exec(auth ?? '')?.[1];
      if (!account) return new Response(null, { status: 401 });
      if (name === 'emby') assert.equal(headers.get('x-emby-token'), 'lyrics-' + account);
      if (path === 'Sessions/Logout') return new Response(null, { status: 204 });
      assert.ok(!url.href.includes('lyrics-'));
      assert.equal(init?.credentials, 'omit');
      assert.equal(init?.redirect, 'error');
      if (name === 'emby' && path === 'Users/' + user(account) + '/Items/' + song) {
        assert.match(url.searchParams.get('Fields') ?? '', /MediaSources/);
        const streams = [3, 5].map(Index => ({ Type: 'Subtitle', Index }));
        return Response.json({ Id: song, Type: 'Audio', MediaSources: [
          { Id: song, MediaStreams: [{ Type: 'Audio', Index: 0 }] },
          { Id: edition, MediaStreams: streams, DefaultSubtitleStreamIndex: 5 },
        ] });
      }
      assert.equal(path, name === 'emby' ? 'Items/' + song + '/' + edition + '/Subtitles/5/Stream.js' : 'Audio/' + song + '/Lyrics');
      served.push(account);
      if (hold) { requested.resolve(); await release.promise; }
      if (status !== 200) return new Response(null, { status });
      return Response.json(name === 'emby' ? { TrackEvents: [
        { Text: account + ' plain', StartPositionTicks: null }, { Text: 'Zero', StartPositionTicks: 0, EndPositionTicks: 5_000_000 },
        { Text: '🎵 verse', StartPositionTicks: '12500000', EndPositionTicks: 25_000_000 },
      ] } : { Metadata: {}, Lyrics: [
        { Text: account + ' plain', Start: null }, { Text: 'Zero', Start: 0 }, { Text: '🎵 verse', Start: '12500000', Cues: [
          { Position: 0, EndPosition: 2, Start: 12_500_000, End: 17_000_000 }, { Position: -1, EndPosition: 8, Start: 0 },
        ] },
      ] });
    } });
    const signIn = (username: string) => hub.connectSlot({ pluginId: plugin.manifest.id, values: { address, username }, deviceId: 'music' });
    const alice = await signIn('alice'), bob = await signIn('bob');
    const entries = [alice, bob].map((slot, i) => ({ slotId: slot.slotId, key: i + 1,
      track: { id: song, title: 'Reprise', duration: 100, position: 0, streamUrl: 'signed-url' } }));
    await hub.saveMusicQueue({ entries, current: 1, position: 7.5 });
    assert.doesNotMatch(JSON.stringify(await hub.loadMusicQueue()), /signed-url/);
    await hub.selectSlot(bob.slotId);
    assert.deepEqual(served, []);
    const lines = await hub.lyrics(song, alice.slotId, edition);
    assert.deepEqual(lines.map(l => [l.text, l.start]), [['alice plain', undefined], ['Zero', 0], ['🎵 verse', 1.25]]);
    if (name === 'emby') {
      assert.equal(lines[1]?.end, 0.5);
      assert.equal(lines[2]?.end, 2.5);
      assert.deepEqual(await hub.lyrics(song, alice.slotId, song), []);
    } else assert.deepEqual(lines[2]?.cues, [{ from: 0, to: 2, start: 1.25, end: 1.7 }]);
    assert.equal((await hub.lyrics(song, bob.slotId, edition))[0]?.text, 'bob plain');
    assert.deepEqual(served, ['alice', 'bob']);
    await assert.rejects(hub.lyrics('../other', alice.slotId, edition), /response/);
    await assert.rejects(hub.lyrics(song, 'missing-slot', edition), /forbidden/);
    status = 404;
    assert.deepEqual(await hub.lyrics(song, alice.slotId, edition), []);
    status = 403;
    await assert.rejects(hub.lyrics(song, bob.slotId, edition), /forbidden/);
    status = 401;
    await assert.rejects(hub.lyrics(song, bob.slotId, edition), /unauthorized/);
    status = 200;
    hold = true;
    const pending = hub.lyrics(song, alice.slotId, edition);
    await requested.promise;
    await hub.removeSlot(alice.slotId);
    release.resolve();
    await assert.rejects(pending, /forbidden/);
    const saved = await hub.loadMusicQueue();
    assert.deepEqual(saved.entries.map(entry => entry.slotId), [bob.slotId]);
    assert.equal(saved.current, undefined);
    assert.equal(saved.position, 0);
    await hub.setPluginEnabled(plugin.manifest.id, false);
    await assert.rejects(hub.lyrics(song, bob.slotId, edition), /forbidden/);
    assert.deepEqual((await hub.loadMusicQueue()).entries, []);
  });
}
