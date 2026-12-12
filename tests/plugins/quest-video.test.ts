import assert from 'node:assert/strict';
import test from 'node:test';
import { connectCatalog } from '../../packages/plugins/source-mediamanager/catalog.mjs';
import { connectJellyfin } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import { connectEmby } from '../../packages/plugins/source-emby/catalog.mjs';
import { nativeDirectVideoProfiles } from '../../apps/tauri/playback/library-profiles.ts';

for (const connect of [connectCatalog, connectJellyfin, connectEmby]) {
  test(connect.name + ' negotiates the headset profile and reads stereo tags only from the selected edition', async () => {
    const movie = 'a'.repeat(32), edition = 'b'.repeat(32), user = 'c'.repeat(32), session = 'd'.repeat(32);
    const source = { Id: edition, Name: 'Alternate', Container: 'mkv', Path: 'https://viewer:fixture@share.example/private/Bay.VR180.mkv?sig=private',
      Video3DFormat: 'HalfTopAndBottom', SupportsDirectPlay: true, MediaStreams: [{ Type: 'Video', Codec: 'hevc', Index: 0 }] };
    const limits = { maxWidth: 8192, maxHeight: 8192, maxFrameRate: 60, maxBitDepth: 10, videoCodecs: ['hevc', 'av1', 'vp9', 'h264'] };
    const codecProfiles: unknown[] = [];
    const transport: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://owner.example');
      if (init?.method === 'HEAD') return new Response(null, { headers: { 'X-Stream-Strip-Mode': 'server' } });
      if (url.pathname.endsWith('/AuthenticateByName')) return Response.json({ User: { Id: user, Name: 'Viewer' }, AccessToken: 'fixture' });
      if (url.pathname.endsWith('/Items/' + movie)) return Response.json({ Id: movie, Type: 'Movie', Name: 'Bay',
        Video3DFormat: 'FullSideBySide', MediaSources: [{ Id: movie }, source] });
      if (url.pathname.endsWith('/Items/' + edition)) return Response.json({ Id: edition, Name: 'Bay' });
      if (url.pathname.endsWith('/PlaybackInfo')) {
        const request = JSON.parse(String(init?.body));
        assert.equal(request.MediaSourceId ?? url.searchParams.get('MediaSourceId'), edition);
        assert.ok(request.DeviceProfile.DirectPlayProfiles.some((profile: { Container: string; VideoCodec: string }) =>
          profile.Container.split(',').includes(source.Container) && profile.VideoCodec.split(',').includes(source.MediaStreams[0]!.Codec)));
        codecProfiles.push(request.DeviceProfile.CodecProfiles);
        return Response.json({ PlaySessionId: session, MediaSources: [{ Id: movie }, source] });
      }
      if (url.pathname.includes('/Sessions/')) return new Response(null, { status: 204 });
      throw Error('Unexpected request');
    };
    const api = await connect({ address: 'https://owner.example', username: 'Viewer', password: '',
      deviceId: 'player', version: '1', transport });
    try {
      const detail = await api.details(movie, edition);
      assert.deepEqual(detail.spatialVideo, { packing: 'half-tab', fileName: 'Bay.VR180.mkv' });
      const options = { mediaSourceId: edition, directVideoProfiles: nativeDirectVideoProfiles };
      for (const videoLimits of [limits, undefined]) {
        const stream = await api.prepare(movie, 15, [], true, { ...options, videoLimits });
        assert.deepEqual(stream.spatialVideo, detail.spatialVideo);
        assert.equal(stream.id, session);
        assert.equal(new URL(stream.url).searchParams.get('MediaSourceId'), edition);
        await api.update(stream.id, 'stop', 21, true);
      }
      assert.deepEqual(codecProfiles, [[{ Type: 'Video', Codec: limits.videoCodecs.join(','),
        Conditions: Object.entries({ Width: 8192, Height: 8192, VideoFramerate: 60, VideoBitDepth: 10 }).map(([Property, limit]) => ({
          Property, Condition: 'LessThanEqual', Value: String(limit), IsRequired: false,
        })) }], undefined]);
      source.MediaStreams[0]!.Codec = 'h264';
      for (const container of ['ssif', 'm2ts', 'mpegts', 'mpeg2ts', 'm2t', 'mk3d']) {
        source.Container = container;
        source.Path = 'https://viewer:fixture@share.example/private/Bay.MVC.' + container + '?sig=private';
        source.Video3DFormat = 'MVC';
        const stream = await api.prepare(movie, 0, [], true, { ...options, videoLimits: limits });
        assert.equal(stream.playMethod, 'DirectPlay');
        assert.equal(stream.extension, container === 'mk3d' ? 'mkv' : 'ts');
        assert.deepEqual(stream.spatialVideo, { packing: 'multiview', fileName: 'Bay.MVC.' + container });
        await api.update(stream.id, 'stop', 0, true);
      }
      for (const suffix of ['opaque.sessionid', 'movie%3Fsig=private.mpegts', 'folder%2Fmovie.mpeg2ts']) {
        source.Path = 'https://share.example/private/' + suffix;
        const stream = await api.prepare(movie, 0, [], true, { ...options, videoLimits: limits });
        assert.equal(stream.spatialVideo?.fileName, undefined);
        assert.equal(stream.spatialVideo?.packing, 'multiview');
        await api.update(stream.id, 'stop', 0, true);
      }
    } finally { await api.signOut(); }
  });
}
