import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMemoryBackend, createScopedStorage, type QualityOption } from '../../packages/plugin-sdk/src/index.ts';
import { portablePlugin, standaloneDescriptor, webPrograms } from '../../tools/portable-plugin.mjs';
import { createPluginRuntimeRegistry } from '../../packages/host-core/src/index.ts';
import { createPlaybackFilterCatalog } from '../../packages/host-core/src/playback-filters.ts';
import { exercisePackageUpdates } from '../tv/package-lifecycle.mjs';

test('a failed or replaced browser build keeps old manifests bound to their own programs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'portable-updates-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await exercisePackageUpdates(root, async () => [...(await webPrograms(root)).values()].map(({ manifest, code }) => ({
    manifest,
    loadModule: () => import('data:text/javascript;base64,' + Buffer.from(code).toString('base64') + '#' + crypto.randomUUID()),
  })), (entries: Parameters<typeof createPlaybackFilterCatalog>[0]) => createPlaybackFilterCatalog(entries, new Set(['tvRemote'])));
});

test('a fresh browser build sees third-party installs and removals and refuses ambiguous ownership', async t => {
  const root = await mkdtemp(join(tmpdir(), 'portable-packages-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const install = (name: string) => cp(join('tests/tv/plugin-fixtures', name), join(root, name), { recursive: true });
  await install('direct-comments');
  await install('alternate-source');
  const first = await webPrograms(root);
  assert.deepEqual([...first.keys()], ['alternate-source', 'direct-comments']);
  await rm(join(root, 'direct-comments'), { recursive: true });
  assert.deepEqual([...(await webPrograms(root)).keys()], ['alternate-source']);
  await install('direct-comments');
  assert.equal((await webPrograms(root)).get('direct-comments')?.file, first.get('direct-comments')?.file);
  await rename(join(root, 'direct-comments'), join(root, 'alias'));
  await assert.rejects(webPrograms(root), /Invalid plugin directory: alias/);
  await writeFile(join(root, 'alias/manifest.json'), JSON.stringify({
    id: 'alternate-source', name: 'Other slot', slot: 'workspace', entry: 'index.mjs', version: '1.0.0',
    requiredHostCapabilities: ['webEngine'],
  }));
  await assert.rejects(webPrograms(root), /Invalid plugin directory: alias/);
  await rm(join(root, 'alias/manifest.json'));
  await assert.rejects(webPrograms(root), /manifest\.json/);
});

test('standalone comment packages can consume a fingerprint without a search operation', async () => {
  const { manifest, code, exports } = await portablePlugin('tests/tv/plugin-fixtures/direct-comments/manifest.json');
  assert.deepEqual(exports, ['fetchDanmakuComments', 'filterDanmakuComments']);
  const registry = createPluginRuntimeRegistry([{
    manifest, loadModule: () => import('data:text/javascript;base64,' + Buffer.from(code).toString('base64')),
  }]);
  const fingerprint = { title: 'Moon', episodeNumber: 7, prefixMd5: 'a'.repeat(32) };
  await assert.rejects(registry.fetchDanmaku(manifest.id, fingerprint), /forbidden/);
  await registry.setPluginEnabled(manifest.id, true);
  const timeline = await registry.fetchDanmaku(manifest.id, fingerprint);
  assert.equal(timeline.length, 2);
  const visible = await registry.filterDanmaku(manifest.id, timeline, [{ id: 'hide', kind: 'keyword', enabled: true, pattern: 'blocked' }]);
  assert.deepEqual(visible.map(item => item.text), ['Moon 7 aaaa en-US']);
  await registry.disposeAll();
});

test('browser and Hermes provider inputs are standalone modules exposing only SDK operations', async () => {
  const programs = await webPrograms();
  const ids = new Set(programs.keys());
  for (const id of ['source-mediamanager', 'source-jellyfin', 'source-emby', 'source-tmdb', 'source-bilibili-api', 'source-alist', 'source-yt-dlp', 'danmaku-dandanplay',
    'mask-mediapipe-selfie', 'shader-pack', 'standard-playback-filters']) assert.ok(ids.has(id), id);
  for (const [id, program] of programs) {
    assert.equal(program.file, 'assets/provider-' + createHash('sha256').update(program.code).digest('hex') + '.js');
    // A data: module has no file base, so any remaining relative import is a hard failure.
    const provider = await import('data:text/javascript;base64,' + Buffer.from(program.code).toString('base64'));
    assert.deepEqual(Object.keys(provider).sort(), [...program.exports].sort());
    assert.ok(Object.values(provider).every(value => typeof value === 'function'));
    if (program.manifest.slot !== 'source') continue;
    assert.equal(provider.playbackTypes, undefined);
    assert.deepEqual(program.exports, ['connectSource', 'restoreSource',
      ...program.manifest.sourceCapabilities?.includes('deviceSignIn') ? ['beginDeviceSignIn'] : [],
      ...program.manifest.sourceCapabilities?.includes('connectionFlow') ? ['beginConnectionFlow'] : [],
    ]);
    // The following fixture speaks the server PlaybackInfo protocol. DASH provider
    // negotiation is covered separately against its own packaged program.
    if (!['source-mediamanager', 'source-emby', 'source-jellyfin'].includes(id)) continue;
    assert.ok(program.manifest.sourceCapabilities?.includes('playback'));
    const itemId = '2'.repeat(32);
    const edition = '22222222-2222-2222-2222-222222222222';
    const fontPath = '/Videos/' + edition + '/' + itemId + '/Attachments/';
    const attachment = { Index: 3, FileName: 'Edition.otf', MimeType: 'font/otf', DeliveryUrl: fontPath + '3' };
    const checking = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    let listing = 0;
    let allowed = true;
    const plans: { rate: number; ticks: number; direct: boolean }[] = [];
    const context = { storage: createScopedStorage(createMemoryBackend(), id, 'session'), locale: 'en-US',
      deviceId: 'player', appVersion: '1.2.3', fetch: async (url: string, init: RequestInit) => {
        const target = new URL(url);
        if (target.pathname.endsWith('/PlaybackInfo')) {
          const headers = new Headers(init.headers);
          const identity = headers.get('X-Emby-Authorization') ?? headers.get('Authorization') ?? '';
          assert.ok(identity.includes(plans.length < 4 ? 'Version="3.4.5"' : 'Version="1.2.3"'), id);
          const plan = JSON.parse(String(init.body)), query = target.searchParams;
          const direct = (plan.EnableDirectPlay ?? (query.get('EnableDirectPlay') === 'true')) as boolean;
          plans.push({ direct, rate: plan.DeviceProfile.MaxStreamingBitrate,
            ticks: Number(plan.StartTimeTicks ?? query.get('StartTimeTicks')) });
          return Response.json({ PlaySessionId: '4'.repeat(32),
            MediaSources: [{ Id: itemId, Container: 'mp4', SupportsDirectPlay: direct, SupportsTranscoding: true,
              TranscodingSubProtocol: 'hls', TranscodingUrl: 'videos/' + itemId + '/master.m3u8?TranscodeReasons=ContainerBitrateExceedsLimit',
              MediaAttachments: [null,
                { ...attachment, DeliveryUrl: 'https://other.invalid/media' + fontPath + '3' },
                { ...attachment, DeliveryUrl: 'https://test.invalid/unrelated' + fontPath + '3' },
                { ...attachment, DeliveryUrl: fontPath.replace(itemId, '5'.repeat(32)) + '3' },
                { ...attachment, DeliveryUrl: fontPath.replace(edition, '6'.repeat(32)) + '3' },
                { ...attachment, DeliveryUrl: fontPath + '4' },
                { ...attachment, DeliveryUrl: '/Videos/' + edition + '/' + itemId + '/stream' },
                { ...attachment, MimeType: 'image/png' }, attachment, attachment,
                { Index: 7, Filename: 'Résumé.ttc', MimeType: 'application/octet-stream',
                  DeliveryUrl: '/media' + fontPath + '7?sig=a%20b%2Bc' },
              ],
              Bitrate: 66000000, MediaStreams: [{ Type: 'Video', Codec: 'h264', Index: 0, Width: 3840, Height: 2160,
                VideoRangeType: 'HDR10', AverageFrameRate: 59.94 }, { Type: 'Audio', Codec: 'aac', Index: 1, IsDefault: true },
                { Type: 'Attachment', Index: 5, Codec: 'ttf', DisplayTitle: 'Other.ttf', DeliveryUrl: 'https://other.invalid' + fontPath + '5' },
                { Type: 'Attachment', Index: 6, Codec: 'ttf', DisplayTitle: 'Other.ttf', DeliveryUrl: fontPath + '6?MediaSourceId=another' },
                { Type: 'Attachment', Index: 8, Codec: 'ttf', DisplayTitle: 'Linked.ttf', DeliveryUrl: fontPath + '8/Stream' },
                { Type: 'Attachment', Index: 11, Codec: 'ttf', DisplayTitle: 'Invalid.ttf', DeliveryUrl: fontPath + '11/Stream/other' },
                { Type: 'Attachment', Index: 12, Codec: 'ttf', DisplayTitle: 'Other.ttf', DeliveryUrl: fontPath + '11/Stream' },
                { Type: 'Attachment', Index: 13, Codec: 'ttf', DisplayTitle: 'Other.ttf', DeliveryUrl: fontPath + '13/Stream?MediaSourceId=another' },
                { Type: 'Attachment', Index: 9, DisplayTitle: 'Signed.otf', DeliveryUrl: '/emby' + fontPath + '9?sig=a%20b%2Bc' },
                { Type: 'Attachment', Index: 10, Codec: 'mjpeg', DisplayTitle: 'cover.jpg', DeliveryUrl: fontPath + '10' },
              ] }] });
        }
        if (target.pathname === '/media/System/Configuration/encoding') {
          if (++listing === 1) { checking.resolve(); await finish.promise; }
          return new Response(null, { status: 403 });
        }
        if (target.pathname.endsWith('/ActiveEncodings') && init.method === 'DELETE') return new Response(null, { status: 204 });
        assert.match(String(url), /^https:\/\/test\.invalid\/media\/(?:emby\/)?Users\/AuthenticateByName$/);
        const headers = new Headers(init.headers);
        assert.match(headers.get('X-Emby-Authorization') ?? headers.get('Authorization') ?? '', /Version="1.2.3"/);
        return Response.json({ AccessToken: 'approved', ServerId: 'library',
          User: { Id: '1'.repeat(32), Name: 'Reader', Policy: { SyncPlayAccess: 'None', EnableVideoPlaybackTranscoding: allowed } } });
      } };
    const first = await provider.connectSource({ address: 'https://test.invalid/media', username: 'Reader', password: '' }, context);
    // A session restored by another build takes its identity from that caller.
    const restored = await provider.restoreSource({ ...context, appVersion: '3.4.5' });
    assert.equal(first.serverId, 'library');
    assert.equal(restored.userId, first.userId);
    assert.equal(restored.accountKind, 'user');
    const select = (session: typeof restored, option: string) => session.selectQuality(option, 34021.333, {
      itemId, supported: [], useDecoder: true, options: { mediaSourceId: itemId },
    });
    const direct = await select(restored, 'original');
    for (const position of [-0.00000001, NaN, Infinity, 1_000_000_000]) {
      await assert.rejects(restored.prepare(itemId, position, [], true), /request/);
      await assert.rejects(restored.update(direct.id, 'start', position, false), /request/);
    }
    assert.equal(direct.qualities[0].hdr, 'HDR10');
    assert.equal(direct.qualities[0].frameRate, 59.94);
    assert.ok(direct.qualities.some((option: QualityOption) => option.tierHint === 'ultra'));
    const pending = id === 'source-emby' ? undefined : restored.subtitleFonts(direct.id);
    if (pending) await Promise.race([checking.promise, pending.then(() => assert.fail('Expected a pending font list'))]);
    const transcode = await select(restored, 'bitrate:4000000');
    assert.equal(transcode.selectedQualityId, 'bitrate:4000000');
    if (pending) {
      // The server deliberately reuses its play session ID. A late reply for
      // the direct file must not leak its attachments into the new session.
      finish.resolve();
      assert.deepEqual(await pending, []);
      assert.deepEqual(await restored.subtitleFonts(transcode.id), [
        { url: 'https://test.invalid/media' + fontPath + '3?ApiKey=approved', fileName: 'Edition.otf', attachment: true },
        { url: 'https://test.invalid/media' + fontPath + '7?sig=a%20b%2Bc', fileName: 'Résumé.ttc', attachment: true },
      ]);
    } else {
      assert.deepEqual(await restored.subtitleFonts('unrelated'), []);
      assert.deepEqual(await restored.subtitleFonts(transcode.id), [
        { url: 'https://test.invalid/media/emby' + fontPath + '8/Stream?api_key=approved', fileName: 'Linked.ttf', attachment: true },
        { url: 'https://test.invalid/media/emby' + fontPath + '9?sig=a%20b%2Bc', fileName: 'Signed.otf', attachment: true },
      ]);
      assert.equal(listing, 0);
    }
    assert.equal((await select(restored, 'auto')).selectedQualityId, 'auto');
    await assert.rejects(select(restored, 'bitrate:Infinity'), /unsupported/);
    await assert.rejects(select(restored, 'bitrate:3500000'), /unsupported/);
    await restored.prepare(itemId, 34.021333, [], true, { preferredTier: 'medium' });
    allowed = false;
    const restricted = await provider.connectSource({ address: 'https://test.invalid/media', username: 'Reader', password: '' }, context);
    assert.deepEqual((await select(restricted, 'original')).qualities.map((q: QualityOption) => q.id), ['original']);
    await assert.rejects(select(restricted, 'bitrate:4000000'), /forbidden/);
    await restricted.prepare(itemId, 34.021333, [], true, { preferredTier: 'medium' });
    assert.deepEqual(plans, [true, false, false, true, true, true].map((direct, index) => ({
      direct, rate: index === 1 || index === 3 ? 4000000 : 2147483647, ticks: 340213330,
    })), id);
  }
});

test('the portable builder follows helper imports and rejects sibling code, host dependencies and runtime imports', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'portable-entry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const plugin = join(await realpath(dir), 'independent');
  await mkdir(join(plugin, 'src'), { recursive: true });
  const manifest = join(plugin, 'manifest.json');
  await writeFile(manifest, JSON.stringify({ id: 'independent', version: '1.0.0', name: 'Independent', slot: 'source', entry: 'src/main.mjs' }));
  await writeFile(join(plugin, 'src/main.mjs'), "export { connectSource } from '../helper.mjs';");
  const helper = join(plugin, 'helper.mjs');
  await writeFile(helper, 'export function connectSource() { return {}; }');
  assert.deepEqual((await portablePlugin(join(dir, 'independent/manifest.json'))).exports, ['connectSource']);
  await assert.rejects(standaloneDescriptor(manifest, join(plugin, 'src/main.mjs')), /standalone/);
  assert.equal(await standaloneDescriptor(manifest, helper), await readFile(helper, 'utf8'));
  await writeFile(join(dir, 'sibling.mjs'), 'export function connectSource() {}');
  for (const code of [
    "export { connectSource } from '../sibling.mjs';",
    "export { connectSource } from '@mediamanager/host-core';",
    'export function connectSource(value) { return import(value.module); }',
    "export function connectSource() { return require('node:fs'); }",
    "export function connectSource() { return eval('globalThis'); }",
    "export function connectSource() { return new Function('return 0'); }",
  ]) {
    await writeFile(helper, code);
    await assert.rejects(portablePlugin(manifest), /outside its package|must reference local files|cannot load code/);
  }
});
