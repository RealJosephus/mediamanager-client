import assert from 'node:assert/strict';
import test from 'node:test';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { sourceEndpoint } from '../../packages/host-core/src/source-endpoint.mjs';
import { isolatedSourceModule } from '../../packages/host-core/src/source-runtime.ts';
import { adjacentProgram, groupGuidePrograms, guideDates, guideTicks, guideWindow, offsetChanges, positionPrograms, programTags, recordingDays, recorderDue, seriesAirtime, validTimerValue } from '../../packages/app-state/src/live-tv.ts';
import { createMemoryBackend, createScopedStorage, type SourcePlugin, type SourceSession } from '../../packages/plugin-sdk/src/index.ts';
import { connectSource as mediaManager, restoreSource as restoreMediaManager } from '../../packages/plugins/source-mediamanager/catalog.mjs';
import { connectSource as jellyfin } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import { connectSource as emby } from '../../packages/plugins/source-emby/catalog.mjs';

const userId = '1'.repeat(32), channelId = '2'.repeat(32), programId = '3'.repeat(32);
const sourceId = 'tuner_source', playId = '4'.repeat(32), liveId = 'shared_tuner_source';
const profiles = [{ name: 'MediaManager', connect: mediaManager }, { name: 'Jellyfin', connect: jellyfin }, { name: 'Emby', connect: emby }];
const beforeDst = '2027-03-28T00:15:00+01:00'; // Saturday in UTC, Sunday on the guide.
const guideStart = '2027-03-27T23:00:00.000Z', guideEnd = '2027-03-28T02:00:00.000Z';
const defaultTimer = { Id: 'default', ProgramId: programId, ChannelId: channelId, Name: 'Night Edition', ServiceName: 'Recorder',
  StartDate: beforeDst, EndDate: '2027-03-28T00:45:00+01:00', PrePaddingSeconds: 37, PostPaddingSeconds: 65,
  Days: ['Sunday'], KeepUpTo: 4, RecordNewOnly: true, SkipEpisodesInLibrary: true };
const empty = () => new Response(null, { status: 204 });

test('fixed series clocks distinguish UTC weekdays, UTC times on any day and server-defined schedules', () => {
  const original = seriesAirtime('utc', false, 'en-GB', 'h23');
  assert.equal(original.fixedLabel, 'library:originalUtcAirtime');
  assert.equal(original.fixedNotice, 'library:fixedUtcNotice');
  assert.match(original.fixedTime!.format(new Date(beforeDst)), /Saturday.*23:15/);
  for (const [mode, editable, notice] of [['utc', true, 'library:fixedTimeNotice'], ['utc-time', false, 'library:dailyUtcNotice']] as const) {
    const clock = seriesAirtime(mode, editable, 'en-GB', 'h23');
    assert.equal(clock.fixedLabel, 'library:originalUtcTime');
    assert.equal(clock.fixedNotice, notice);
    const parts = (iso: string) => clock.fixedTime!.formatToParts(new Date(iso));
    assert.equal(parts(beforeDst).some(part => part.type === 'weekday'), false);
    assert.equal(clock.fixedTime!.resolvedOptions().timeZone, 'UTC');
    const hour = (iso: string) => parts(iso).find(part => part.type === 'hour')?.value;
    assert.equal(hour(beforeDst), '23');
    assert.equal(hour('2027-03-07T20:30:00-05:00'), '01');
    assert.equal(hour('2027-03-14T20:30:00-04:00'), '00');
    assert.equal(hour('2027-11-07T01:30:00-04:00'), '05');
    assert.equal(hour('2027-11-07T01:30:00-05:00'), '06');
  }
  assert.deepEqual(seriesAirtime('server', false, 'en-US', 'auto'), {
    fixedLabel: 'library:originalAirtime', fixedNotice: 'library:fixedServerNotice', fixedTime: undefined,
  });
});

type WireRequest = { path: string; url: URL; method: string; body: Record<string, any>; match: string | null; signal?: AbortSignal };
const timerResponse = (record: object, tag = '"schedule,1"') => Response.json(record, { headers: { ETag: tag } });
async function fixture(profile: typeof profiles[number], handler: (input: WireRequest) => Response | Promise<Response>,
  policy = { EnableLiveTvAccess: true, EnableLiveTvManagement: true }) {
  const address = 'https://guide.invalid/proxy', prefix = '/proxy/' + (profile.name === 'Emby' ? 'emby/' : '');
  const requests: WireRequest[] = [];
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), headers = new Headers(init?.headers);
    assert.equal(url.origin, 'https://guide.invalid');
    assert.ok(url.pathname.startsWith(prefix));
    const path = url.pathname.substring(prefix.length);
    const auth = headers.get(profile.name === 'Emby' ? 'X-Emby-Authorization' : 'Authorization');
    assert.match(auth ?? '', /DeviceId="tv-test"/);
    if (path === 'Users/AuthenticateByName') return Response.json({ AccessToken: 'test-token', ServerId: 'guide-server',
      User: { Id: userId, Name: 'Viewer', Policy: policy } });
    assert.match(auth ?? '', /Token="test-token"/);
    const request = { url, path, method: init?.method ?? 'GET', body: JSON.parse(String(init?.body ?? '{}')),
      match: headers.get('If-Match'), signal: init?.signal ?? undefined };
    requests.push(request);
    return handler(request);
  };
  const context = { deviceId: 'tv-test', appVersion: 'test-version', locale: 'en-US',
    storage: createScopedStorage(createMemoryBackend(), 'source-test', 'one'), fetch: transport };
  const session: SourceSession = await profile.connect({ address, username: 'viewer', password: 'pass' }, context);
  return { session, context, requests, prefix };
}

test('the guide clock revisits the first and final minute of an active reservation', () => {
  const start = Date.parse(guideStart), end = Date.parse(guideEnd);
  const row = { id: programId, channelId, title: 'News', startIso: guideStart, endIso: guideEnd, timerId: 'timer' };
  assert.equal(recorderDue([row], start - 60000, start - 1), false);
  assert.equal(recorderDue([row], start - 1, start), true);
  assert.equal(recorderDue([row], start, start + 60000), true);
  assert.equal(recorderDue([row], end - 1, end + 1), true);
  assert.equal(recorderDue([row], end, end + 60000), false);
  assert.equal(recorderDue([{ ...row, recording: true }], end, end + 60000), true);
  assert.equal(recorderDue([{ ...row, timerId: undefined }], start, end), false);
});

async function isolatedGuide(session: SourceSession) {
  const manifest: SourcePlugin['manifest'] = { id: 'guide-test', name: 'Guide', version: '1', slot: 'source',
    sourceCapabilities: ['liveTvDvr', 'manageRecordings', 'playback', 'profileLock'] };
  const isolated = isolatedSourceModule(manifest, () => {
    const lifetime = new AbortController();
    const invoke = sourceEndpoint({ connectSource: () => ({ ...session, accountKind: 'user',
      async profileLockEnabled() { return true; }, async setProfileLock() {},
      async verifyProfilePin(pin: string) { return pin === '7412' ? 'accepted' : 'rejected'; },
    }) }, {}, () => undefined, () => undefined);
    return {
      lifetime: lifetime.signal, async close() { lifetime.abort(); }, download() { throw new Error('unexpected'); },
      async call<T>(name: string, ...args: unknown[]) { return await invoke(name, JSON.parse(JSON.stringify(args))) as T; },
    };
  });
  const hub = createLibraryHub([{ manifest, connect: isolated.connectSource! }], '1');
  const { slotId } = await hub.connectSlot({ pluginId: manifest.id, deviceId: 'tv-test',
    values: { address: 'https://guide.invalid/proxy' } });
  assert.equal(await hub.setProfileLock(slotId, '7412'), 'accepted');
  return { hub, slotId };
}

for (const profile of profiles) {
  test(profile.name + ' scopes guide tags to the authenticated user and composes them with station filters', async () => {
    const root = profile.name === 'MediaManager' ? 'emby/LiveTv/' : 'LiveTv/';
    let rows: object[] = [{ Id: 'coast', Name: 'Coastal news' }];
    const { session, requests } = await fixture(profile, ({ path, method, url }) => {
      assert.equal(method, 'GET');
      assert.equal(url.searchParams.get('UserId'), userId);
      if (path === root + 'ChannelTags') return Response.json({ Items: rows, TotalRecordCount: 21 });
      assert.equal(path, root + 'Channels');
      return Response.json({ Items: [{ Id: channelId, Name: 'Studio', UserData: { IsFavorite: true } }] });
    });
    if (profile.name === 'Jellyfin') {
      assert.equal(session.listChannelTags, undefined);
      await assert.rejects(session.listChannels!(0, 13, { tagIds: ['coast'] }), /unsupported/);
      assert.equal(requests.length, 0);
      return;
    }
    assert.ok(session.listChannelTags);
    assert.deepEqual(await session.listChannelTags(20, 21, ' News '), [{ id: 'coast', name: 'Coastal news' }]);
    assert.deepEqual(Object.fromEntries(requests[0]!.url.searchParams), {
      UserId: userId, StartIndex: '20', Limit: '21', SearchTerm: 'News', SortBy: 'SortName', SortOrder: 'Ascending',
      EnableImages: 'false', EnableUserData: 'false',
    });
    const page = await session.listFavoriteChannels!(12, 13, { tagIds: ['coast', 'sports', 'coast'], guideOrder: 'number' });
    assert.equal(page[0]?.id, channelId);
    const query = requests[1]!.url.searchParams;
    assert.equal(query.get('TagIds'), 'coast,sports');
    assert.equal(query.get('IsFavorite'), 'true');
    assert.equal(query.get('StartIndex'), '12');
    assert.equal(query.get('Limit'), '13');
    if (profile.name === 'Emby') assert.equal(query.get('SortBy'), 'ChannelNumber,SortName');
    await assert.rejects(session.listChannels!(0, 13, { tagIds: ['coast,sports'] }), /response/);
    await assert.rejects(session.listChannelTags(-1, 21, ''), /request/);
    assert.equal(requests.length, 2);
    for (const row of [{ Id: 'a', Name: ' ' }, { Name: 'Missing ID' }, { Id: 'a,b', Name: 'Ambiguous' }]) {
      rows = [row];
      await assert.rejects(session.listChannelTags(0, 21, ''), /response/);
    }
  });

  test(profile.name + ' fills only the requested guide page when the server caps offsets and retains every filter', async () => {
    let mode = '';
    const calls: number[][] = [];
    const { session } = await fixture(profile, ({ url, path, method }) => {
      assert.equal(method, 'GET');
      if (path === 'LiveTv/GuideInfo') return Response.json({ StartDate: guideStart, EndDate: guideEnd });
      const q = url.searchParams;
      assert.equal(q.get('UserId'), userId);
      const start = Number(q.get('StartIndex')), limit = Number(q.get('Limit'));
      calls.push([start, limit]);
      if (path.endsWith('/ChannelTags')) {
        assert.equal(q.get('SearchTerm'), 'Station');
      } else if (path.endsWith('/Channels')) {
        assert.equal(q.get('IsFavorite'), 'true');
        assert.equal(q.get('TagIds'), profile.name === 'Jellyfin' ? null : 'coast');
      } else {
        assert.equal(path, 'LiveTv/Programs');
        assert.equal(q.get('EnableTotalRecordCount'), 'true');
        if (q.has('MinStartDate')) {
          assert.equal(q.get('IsSports'), 'true');
          assert.equal(q.get('HasAired'), 'false');
        } else assert.equal(q.get('ChannelIds'), channelId);
      }
      const Items = Array.from({ length: Math.min(2, limit) }, (_, index) => {
        const id = (mode === 'repeated' ? 0 : start) + index;
        return { Id: 'row-' + id, Name: 'Station ' + id, UserData: { IsFavorite: true },
          ChannelName: 'Station', ChannelId: channelId, StartDate: beforeDst, EndDate: guideEnd };
      });
      return Response.json({ Items: mode === 'empty' && start > 1 ? [] : Items,
        StartIndex: mode === 'rewind' ? 0 : start, TotalRecordCount: 80 });
    });
    const expected = ['row-1', 'row-2', 'row-3', 'row-4', 'row-5'];
    const channels = () => session.listFavoriteChannels!(1, 5, session.listChannelTags ? { tagIds: ['coast'] } : {});
    assert.deepEqual((await channels()).map(row => row.id), expected);
    assert.deepEqual(calls.splice(0), [[1, 5], [3, 3], [5, 1]]);
    if (session.listChannelTags) {
      assert.deepEqual((await session.listChannelTags(1, 5, 'Station')).map(row => row.id), expected);
      assert.deepEqual(calls.splice(0), [[1, 5], [3, 3], [5, 1]]);
    }
    const next = await session.listSuggestedPrograms!({ when: 'upcoming', category: 'sports' }, 1, 4);
    assert.deepEqual(next.entries.map(row => row.id), expected.slice(0, 4));
    assert.equal(next.next, 5);
    assert.deepEqual(calls.splice(0), [[1, 5], [3, 3], [5, 1]]);
    for (mode of ['rewind', 'empty', 'repeated']) {
      await assert.rejects(channels(), /response/);
      await assert.rejects(session.epgGrid!(guideStart, guideEnd, [channelId]), /response/);
    }
  });

  test(profile.name + ' treats profile and policy notices as authenticated settings invalidations', async () => {
    const { session, requests } = await fixture(profile, () => assert.fail('Unexpected settings request'));
    for (const name of ['UserUpdated', 'UserConfigurationUpdated', 'UserPolicyUpdated', 'ServerConfigurationUpdated']) {
      assert.equal(session.realtime?.invalidationTypes[name], 'configuration-changed');
    }
    assert.equal(requests.length, 0);
  });

  test(profile.name + ' scopes recorder notifications to the active guide without polling', async () => {
    const { session, requests } = await fixture(profile, () => assert.fail('Unexpected guide request'));
    for (const name of ['TimerCreated', 'TimerCancelled', 'SeriesTimerCreated', 'SeriesTimerCancelled', 'RecordingStarted', 'RecordingEnded']) {
      assert.equal(session.realtime?.invalidationTypes[name], 'recordings-changed');
    }
    assert.equal(requests.length, 0);
  });

  test(profile.name + ' pages channel favorites on the current account and keeps image URLs credential free', async () => {
    const favoritePath = profile.name === 'Emby' ? 'Users/' + userId + '/FavoriteItems/' + channelId : 'UserFavoriteItems/' + channelId;
    let favorite = false, rejectFilter = false;
    const { session, requests, prefix } = await fixture(profile, ({ path, method, url }) => {
      if (path === favoritePath) {
        assert.ok(method === 'POST' || method === 'DELETE');
        favorite = method === 'POST';
        return empty();
      }
      assert.equal(path, 'LiveTv/Channels');
      assert.equal(method, 'GET');
      assert.equal(url.searchParams.get('UserId'), userId);
      assert.equal(url.searchParams.get('EnableUserData'), 'true');
      if (url.searchParams.has('IsFavorite') && !favorite && !rejectFilter) return Response.json({ Items: [], TotalRecordCount: 0 });
      return Response.json({ Items: [{ Id: channelId, Number: '17', Name: 'Weather', ImageTags: { Primary: 'station-tag' },
        UserData: { IsFavorite: favorite } }], TotalRecordCount: 1 });
    });
    const station = (await session.listChannels!(0, 13, { guideOrder: 'recent' }))[0]!;
    assert.equal(station.favorite, false);
    assert.equal(station.logoUrl, 'https://guide.invalid' + prefix + 'Items/' + channelId + '/Images/Primary?tag=station-tag&maxWidth=240');
    const first = requests.at(-1)!.url.searchParams;
    if (profile.name === 'Emby') {
      assert.equal(first.get('SortBy'), 'DatePlayed,ChannelNumber,SortName');
      assert.equal(first.get('SortOrder'), 'Descending');
      assert.equal(first.has('EnableFavoriteSorting'), false);
    } else assert.equal(first.get('EnableFavoriteSorting'), 'true');
    assert.deepEqual(await session.listFavoriteChannels!(12, 13), []);
    const filtered = requests.at(-1)!.url.searchParams;
    assert.deepEqual([filtered.get('IsFavorite'), filtered.get('StartIndex'), filtered.get('Limit')], ['true', '12', '13']);
    await session.setFavorite!(channelId, true);
    const [saved] = await session.listFavoriteChannels!(0, 13, { guideChannelStyle: 'name', guideOrder: 'favorite-name' });
    assert.equal(saved?.favorite, true); assert.equal(saved?.logoUrl, undefined);
    assert.equal(requests.at(-1)!.url.searchParams.get('EnableImages'), 'false');
    if (profile.name === 'Emby') assert.equal(requests.at(-1)!.url.searchParams.get('SortBy'), 'IsFavorite,SortName');
    await session.setFavorite!(channelId, false);
    rejectFilter = true;
    await assert.rejects(session.listFavoriteChannels!(0, 13), /response/);
    await assert.rejects(session.listChannels!(-1, 13), /response/);
    assert.deepEqual(requests.filter(row => row.path === favoritePath).map(row => row.method), ['POST', 'DELETE']);
  });

  test(profile.name + ' verifies the current airing before opening one timer or a series rule', async t => {
    const show = { ...defaultTimer, Id: programId, ChannelName: 'City station', TimerId: 'solo', Status: 'InProgress',
      SeriesTimerId: 'rule', IsSeries: true };
    const solo = { ...defaultTimer, Id: 'solo' };
    const { session, requests } = await fixture(profile, ({ path, method }) => {
      assert.equal(method, 'GET');
      if (path === 'LiveTv/Programs/' + programId) return Response.json(show);
      if (path === 'LiveTv/Timers/solo') return timerResponse(solo);
      if (path === 'LiveTv/SeriesTimers/rule') return timerResponse({ ...defaultTimer, Id: 'rule',
        ProgramId: 'pilot', ChannelId: 'original', RecordAnyChannel: true });
      throw new Error('Unexpected request ' + path);
    });
    const plugin: SourcePlugin = { manifest: { id: 'guide-test', name: 'Guide', version: '1.0.0', slot: 'source',
      sourceCapabilities: ['liveTvDvr', 'manageRecordings', 'playback'] }, connect: async () => session };
    const hub = createLibraryHub([plugin], '1');
    t.after(() => hub.close());
    const { slotId } = await hub.connectSlot({ pluginId: 'guide-test', values: {}, deviceId: 'A' });
    const { entry, programTimerAvailable } = await hub.liveProgram(slotId, { id: programId, channelId });
    assert.ok(programTimerAvailable && entry.recording);
    assert.equal((await hub.programTimer(slotId, entry, false)).id, 'solo');
    assert.equal((await hub.programTimer(slotId, entry, true)).programId, 'pilot');
    solo.ChannelId = 'swapped';
    await assert.rejects(hub.programTimer(slotId, entry, false), /timer-changed/);
    const reads = requests.length;
    show.SeriesTimerId = 'new-rule';
    await assert.rejects(hub.programTimer(slotId, entry, true), /timer-changed/);
    show.ChannelId = 'other';
    await assert.rejects(hub.programTimer(slotId, entry, false), /broadcast-changed/);
    assert.deepEqual(requests.slice(reads).map(row => row.path), Array(2).fill('LiveTv/Programs/' + programId));
    show.ChannelId = channelId;
    show.Status = 'Cancelled';
    show.TimerId = '0'.repeat(32);
    const repeat = await session.programDetails!(programId);
    assert.equal(repeat.timerId, undefined);
    assert.equal(repeat.recording, false);
    assert.equal(repeat.seriesTimerId, 'new-rule');
    show.TimerId = '../timer';
    await assert.rejects(session.programDetails!(programId), /response/);
    show.TimerId = '';
    show.SeriesTimerId = 'invalid?rule';
    await assert.rejects(session.programDetails!(programId), /response/);
  });

  test(profile.name + ' cancels retired guide and DVR reads across the isolated source bridge', { timeout: 10000 }, async t => {
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    let fresh = false;
    const { session, requests } = await fixture(profile, async ({ path, method, signal }) => {
      assert.equal(method, 'GET');
      if (fresh) return Response.json({ Items: [{ Id: channelId, Name: 'Studio' }], TotalRecordCount: 1 });
      assert.ok(signal);
      signals.push(signal);
      if (signals.length === expected) entered.resolve();
      await finish.promise;
      // Late responses would cause another channel lookup or page request.
      if (path === 'LiveTv/GuideInfo') return Response.json({ StartDate: guideStart, EndDate: guideEnd });
      if (path.endsWith('/' + programId)) return Response.json({ ...defaultTimer, Id: programId });
      return Response.json({ Items: [{ ...defaultTimer, Id: channelId }], TotalRecordCount: 2 });
    });
    const { hub, slotId } = await isolatedGuide(session);
    t.after(() => { finish.resolve(); return hub.close(); });
    const owner = new AbortController(), signal = owner.signal;
    const calls = [
      hub.liveChannels(slotId, 0, false, undefined, signal),
      hub.liveChannels(slotId, 0, true, undefined, signal),
      hub.liveGuideRange(slotId, signal),
      hub.livePrograms(slotId, guideStart, guideEnd, [channelId], signal),
      hub.suggestedPrograms(slotId, { when: 'upcoming' }, 0, signal),
      hub.liveProgram(slotId, { id: programId }, signal),
      hub.recordings(slotId, 0, signal),
      hub.recordingTimers(slotId, signal),
      hub.recordingDefaults(slotId, { programId, channelId, series: false, recordAnyTime: true }, signal),
      ...(session.listChannelTags ? [hub.liveChannelTags(slotId, 0, 'local', signal)] : []),
    ];
    const expected = calls.length + 2; // The timer list and the archive each use two parallel reads.
    const rejected = calls.map(call => assert.rejects(call, /left guide/));
    await Promise.race([entered.promise, ...rejected]);
    owner.abort(new Error('left guide'));
    await Promise.all(rejected);
    assert.equal(signals.length, expected);
    assert.ok(signals.every(request => request.aborted));
    finish.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, expected);
    fresh = true;
    const resumed = await hub.liveChannels(slotId);
    assert.equal(resumed.entries[0]?.name, 'Studio');
    assert.equal(requests.length, expected + 1);
  });

  test(profile.name + ' a failed DVR branch stops its sibling without cancelling the caller', async () => {
    for (const timers of [false, true]) {
      const owner = new AbortController();
      let sibling: AbortSignal | undefined;
      const { session } = await fixture(profile, async ({ path, url, signal }) => {
        if (path === 'LiveTv/Timers' || url.searchParams.has('IsInProgress')) return new Response(null, { status: 503 });
        sibling = signal;
        return new Promise<Response>((_, reject) => signal?.addEventListener('abort', () => reject(Error('cancelled'))));
      });
      await assert.rejects(timers ? session.listRecordingTimers!(owner.signal) : session.listRecordings!(0, 30, owner.signal), /request/);
      assert.equal(sibling?.aborted, true);
      assert.equal(owner.signal.aborted, false);
    }
  });

  test(profile.name + ' revokes concurrent recorder preflights across the isolated source bridge', async t => {
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [], writes: string[] = [];
    const saved = { ...defaultTimer, Id: 'timer', RecordAnyTime: true, RecordAnyChannel: false };
    const { session } = await fixture(profile, async ({ path, method, signal }) => {
      if (method !== 'GET') { writes.push(path); return empty(); }
      if (path === 'LiveTv/Timers' || path === 'LiveTv/SeriesTimers') return Response.json({ Items: [saved] });
      assert.ok(signal);
      signals.push(signal);
      if (signals.length === 3) entered.resolve();
      // Even if a provider or a cached response completes after cancellation,
      // it must not start a mutation with the previous profile's authority.
      await finish.promise;
      return path.endsWith('/Defaults') ? timerResponse(defaultTimer) : timerResponse(saved);
    });
    const { hub, slotId } = await isolatedGuide(session);
    t.after(() => { finish.resolve(); return hub.close(); });
    const [, expected] = (await hub.recordingTimers(slotId)).entries;
    assert.ok(expected?.series);
    const input = { programId, channelId, series: false, recordAnyTime: true };
    const pending = [
      hub.scheduleRecording(slotId, input),
      hub.editRecordingTimer(slotId, 'timer', true, { expected, prePaddingSeconds: 30, postPaddingSeconds: 65 }),
      hub.cancelRecordingTimer(slotId, 'timer', true, expected),
    ].map(request => assert.rejects(request, /forbidden/));
    await Promise.race([entered.promise, ...pending]);
    await hub.lockProfiles();
    assert.equal(await hub.unlockProfile(slotId, '7412'), 'accepted');
    finish.resolve();
    await Promise.all(pending);
    assert.deepEqual(signals.map(signal => signal.aborted), [true, true, true]);
    assert.deepEqual(writes, []);
    await hub.scheduleRecording(slotId, input);
    assert.deepEqual(writes, ['LiveTv/Timers']);
    assert.equal(signals.at(-1)?.aborted, false);
  });

  test(profile.name + ' follows a growing recording without opening a tuner or treating the library file as live', async t => {
    const capture = '9'.repeat(32), supported = ['application/vnd.apple.mpegurl'];
    let offers: Record<string, unknown>[] | undefined;
    const video = { Container: 'mp4', Protocol: 'File', DefaultAudioStreamIndex: 1,
      MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' }, { Type: 'Audio', Index: 1, Codec: 'aac', IsDefault: true }] };
    const { session, requests } = await fixture(profile, ({ path }) => {
      if (path === 'Users/' + userId + '/Items/' + channelId) return Response.json({
        Id: channelId, Name: 'Studio broadcast', Type: 'Recording', MediaType: 'Video', Status: 'InProgress',
        CanDownload: true, RunTimeTicks: 900000000, PartCount: 2, UserData: { Played: true, PlaybackPositionTicks: 310000000 },
        MediaSources: [{ ...video, Id: channelId, Type: 'Placeholder' }],
      });
      if (path === 'Items/' + channelId + '/PlaybackInfo') return Response.json({
        PlaySessionId: playId, MediaSources: offers ?? [
          { ...video, Id: channelId, SupportsDirectPlay: true, SupportsDirectStream: true },
          { ...video, Id: sourceId, IsInfiniteStream: true, RequiresOpening: true, OpenToken: 'do-not-open' },
          { ...video, Id: capture, Container: 'ts', IsInfiniteStream: true, SupportsDirectPlay: false, SupportsDirectStream: false,
            SupportsTranscoding: true, TranscodingContainer: 'ts', TranscodingSubProtocol: 'hls',
            EncoderPath: 'http://127.0.0.1:8096/LiveTv/LiveRecordings/' + capture + '/stream',
            TranscodingUrl: '/Videos/' + channelId + '/master.m3u8?MediaSourceId=' + capture + '&ApiKey=test-token' },
        ],
      });
      if (path === 'Videos/ActiveEncodings' || path.startsWith('Sessions/')) return empty();
      throw new Error('Unexpected request ' + path);
    });
    t.after(() => session.signOut());
    const detail = await session.details!(channelId);
    const queued = await session.receiverMedia!(channelId, channelId);
    assert.ok(queued.kind === 'video');
    for (const movie of [detail, queued.movie]) {
      assert.equal(movie.growingRecording, true);
      assert.equal(movie.versionIdIsPlaceholder, true);
      assert.equal(movie.position, 0);
      assert.equal(movie.duration, 0);
      assert.equal(movie.played, undefined);
      assert.equal(movie.versions[0]?.downloadable, false);
      assert.equal(movie.versions[0]?.partCount, undefined);
    }
    const live = await session.prepare!(channelId, 0, supported, true, { growingRecording: detail.growingRecording });
    assert.equal(live.mediaSourceId, capture);
    assert.ok(live.isHls && live.isLive);
    assert.equal(new URL(live.url).origin, 'https://guide.invalid');
    assert.equal(new URL(live.url).searchParams.get('MediaSourceId'), capture);
    await session.update!(live.id, 'start', 0, false, undefined, false, 90);
    await session.update!(live.id, 'stop', 5, true);
    const report = requests.find(row => row.path === 'Sessions/Playing')?.body;
    assert.equal(report?.RunTimeTicks, undefined);
    assert.deepEqual([report?.MediaSourceId, report?.CanSeek, report?.LiveStreamId], [capture, false, undefined]);
    const cleanup = requests.filter(row => row.path === 'Videos/ActiveEncodings');
    assert.equal(cleanup.length, 1);
    assert.equal(cleanup[0]!.url.searchParams.get(profile.name === 'Emby' ? 'PlaySessionId' : 'playSessionId'), live.id);
    const file = await session.prepare!(channelId, 0, supported, true, { growingRecording: true, mediaSourceId: channelId });
    assert.equal(file.mediaSourceId, channelId);
    assert.ok(!file.isLive);
    await session.update!(file.id, 'stop', 0, true);
    const movie = await session.prepare!(channelId, 0, supported, true);
    assert.equal(movie.mediaSourceId, channelId);
    await session.update!(movie.id, 'stop', 0, true);
    const stored = { ...video, Id: channelId, SupportsDirectPlay: true, SupportsDirectStream: true };
    const running = { ...stored, Id: capture, IsInfiniteStream: true };
    const watch = (mediaSourceId?: string) => session.prepare!(channelId, 0, supported, true, { growingRecording: true, mediaSourceId });
    for (const flags of [{ RequiresOpening: true }, { RequiresClosing: true }, { LiveStreamId: liveId },
      { Type: 'Placeholder' }, { Type: 2 }, { Type: 'PLACEHOLDER' }, { IsPlaceHolder: true }, { IsPlaceholder: true }]) {
      offers = [{ ...running, ...flags }];
      await assert.rejects(watch(), /unsupported/);
      await assert.rejects(watch(capture), /unsupported/);
      // Outside the guide, a stale regular file must not claim another
      // session's lease or hide the valid edition that follows it.
      offers = [{ ...stored, ...flags }, { ...stored, Id: capture }];
      await assert.rejects(session.prepare!(channelId, 0, supported, true, { mediaSourceId: channelId }), /unsupported/);
      const next = await session.prepare!(channelId, 0, supported, true);
      assert.equal(next.mediaSourceId, capture);
      await session.update!(next.id, 'stop', 0, true);
    }
    offers = [stored, running, { ...running, Id: '8'.repeat(32) }];
    await assert.rejects(watch(), /unsupported/);
    const selected = await watch(capture);
    assert.ok(selected.isLive && selected.mediaSourceId === capture);
    await session.update!(selected.id, 'stop', 0, true);
    offers = [stored];
    const archived = await watch();
    assert.ok(!archived.isLive && archived.mediaSourceId === channelId);
    await session.update!(archived.id, 'stop', 0, true);
    assert.equal(requests.some(row => row.path.startsWith('LiveStreams/')), false);
  });

  test(profile.name + ' distinguishes DASH manifests from their MP4 segments for movies and live channels', async () => {
    let live = false;
    const { session } = await fixture(profile, ({ path }) => {
      if (path === 'Items/' + channelId + '/PlaybackInfo') {
        return Response.json({ PlaySessionId: live ? '6'.repeat(32) : playId, MediaSources: [{
          Id: channelId, SupportsDirectPlay: false, SupportsTranscoding: true, TranscodingContainer: 'mp4',
          Container: 'mkv', DefaultAudioStreamIndex: 1,
          MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' }, { Type: 'Audio', Index: 1, Codec: 'aac', IsDefault: true }],
          TranscodingSubProtocol: live ? 'DASH' : undefined,
          TranscodingUrl: live ? '/Videos/channel/manifest' : '/Videos/movie/master.mpd?ApiKey=test-token',
        }] });
      }
      if (path === 'Videos/ActiveEncodings' || path.startsWith('Sessions/')) return empty();
      throw new Error('Unexpected request ' + path);
    });
    const supported = ['application/vnd.apple.mpegurl', 'video/mp4; codecs="avc1.42E01E"'];
    try {
      const movie = await session.prepare!(channelId, 0, supported, true);
      assert.equal(movie.extension, 'mpd');
      assert.equal(movie.contentType, undefined);
      assert.equal(movie.isHls, false);
      await session.update!(movie.id, 'stop', 0, true);
      live = true;
      const channel = await session.prepareLiveChannel!(channelId, supported, true);
      assert.equal(channel.extension, 'mpd');
      assert.equal(channel.isHls, false);
      assert.equal(channel.isLive, true);
      await session.update!(channel.id, 'stop', 0, true);
    } finally { await session.signOut(); }
  });

  test(profile.name + ' normalizes guide coverage instants and rejects ambiguous or empty ranges', async () => {
    let response: Record<string, unknown> = { StartDate: beforeDst, EndDate: guideEnd };
    const { session } = await fixture(profile, ({ path, method }) => {
      assert.equal(path, 'LiveTv/GuideInfo');
      assert.equal(method, 'GET');
      return Response.json(response);
    });
    assert.deepEqual(await session.guideRange!(), { startIso: new Date(beforeDst).toISOString(), endIso: guideEnd });
    for (response of [{}, { StartDate: guideStart, EndDate: guideStart }, { StartDate: guideEnd, EndDate: guideStart },
      { StartDate: '2027-03-28T00:15:00', EndDate: guideEnd }]) await assert.rejects(session.guideRange!(), /response/);
  });

  test(profile.name + ' retains live recommendation rank and uses real offsets for upcoming broadcasts', async () => {
    const calls: string[][] = [];
    const { session } = await fixture(profile, ({ url, path }) => {
      if (path === 'LiveTv/GuideInfo') return Response.json({ StartDate: guideStart, EndDate: guideEnd });
      const q = url.searchParams;
      assert.equal(q.get('UserId'), userId);
      assert.equal(q.get('Fields'), 'Overview,ChannelInfo');
      const airing = q.get('IsAiring') === 'true';
      assert.equal(q.get('IsAiring'), airing ? 'true' : null);
      assert.equal(q.get('MinStartDate'), airing ? null : new Date(Date.parse(guideStart) + 1).toISOString());
      assert.equal(path, airing ? 'LiveTv/Programs/Recommended' : 'LiveTv/Programs');
      assert.equal(q.get('SortBy'), airing ? null : 'StartDate');
      assert.equal(q.get('SortOrder'), airing ? null : 'Ascending');
      assert.equal(q.get('HasAired'), airing ? null : 'false');
      assert.equal(q.get(airing ? 'IsNews' : 'IsSeries'), 'true');
      calls.push([q.get('StartIndex')!, q.get('Limit')!]);
      const start = airing ? 0 : Number(q.get('StartIndex'));
      const Items = ['third', 'first', 'second'].map(Id => ({ Id, ChannelId: channelId, ChannelName: 'Local',
        ChannelNumber: '7.2', Name: Id, StartDate: guideStart, EndDate: guideEnd, IsNews: airing, IsSeries: !airing,
        IsLive: airing, TimerId: 'scheduled' })).slice(start, start + Number(q.get('Limit')));
      return Response.json({ Items, TotalRecordCount: airing ? 200 : 0 });
    });
    const recommended = session.listSuggestedPrograms!;
    const now = { when: 'now', category: 'news' } as const;
    const page = await recommended(now, 0, 2);
    assert.deepEqual(page.entries.map(item => item.id), ['third', 'first']);
    assert.equal(page.next, 2);
    const last = await recommended(now, page.next!, 2);
    assert.equal(last.next, null);
    assert.deepEqual(last.entries.map(item => item.id), ['second']);
    const row = last.entries[0]!;
    assert.equal(row.timerId, 'scheduled');
    assert.equal(row.category, 'news');
    assert.equal(row.indicators?.live, true);
    assert.deepEqual(row.channel, { id: channelId, name: 'Local', number: '7.2' });
    const future = await recommended({ when: 'upcoming', category: 'series' }, 1, 1);
    assert.deepEqual(future.entries.map(item => item.id), ['first']);
    assert.equal(future.next, 2);
    await assert.rejects(recommended(now, -1, 2), /request/);
    await assert.rejects(recommended({ ...now, category: 'constructor' as never }, 0, 2), /request/);
    assert.deepEqual(calls, [['0', '3'], ['0', '5'], ['1', '2']]);
  });

  test(profile.name + ' pages overlapping guide programs, reads recorder defaults and manages both timer types', async () => {
    const { session, requests } = await fixture(profile, ({ path, method, url }) => {
      if (path === 'LiveTv/Channels') {
        assert.equal(url.searchParams.get('UserId'), userId);
        assert.equal(url.searchParams.get('Limit'), '13');
        assert.equal(url.searchParams.get('EnableFavoriteSorting'), 'true');
        return Response.json({ Items: [{ Id: channelId, Number: '7.2', Name: 'News', CurrentProgram: { Name: 'Night Edition' } }] });
      }
      if (path === 'LiveTv/Programs') {
        assert.equal(url.searchParams.get('MinEndDate'), guideStart);
        assert.equal(url.searchParams.get('MaxStartDate'), guideEnd);
        assert.equal(url.searchParams.get('ChannelIds'), channelId);
        const row = { Id: programId, ChannelId: channelId, Name: 'Night Edition', IsSeries: true, IsSports: true, IsNews: true, IsPremiere: true, IsLive: true,
          StartDate: '2027-03-27T22:30:00Z', EndDate: '2027-03-28T00:30:00Z' };
        return Response.json({ TotalRecordCount: 3, Items: url.searchParams.get('StartIndex') === '0' ? [row] : [
          { ...row, Id: 'overlapping', StartDate: beforeDst }, { ...row, Id: 'ended', EndDate: guideStart },
        ] });
      }
      if (path === 'LiveTv/Timers/Defaults') {
        assert.equal(url.searchParams.get('ProgramId'), programId);
        return Response.json(defaultTimer);
      }
      if (path === 'LiveTv/Timers' || path === 'LiveTv/SeriesTimers') {
        return method === 'POST' ? empty() : Response.json({ Items: [{ ...defaultTimer, Id: 'timer', Status: 'New' }] });
      }
      if (path === 'LiveTv/Timers/timer' && method === 'GET') return timerResponse({ ...defaultTimer, Id: 'timer' });
      if (path === 'LiveTv/SeriesTimers/timer' && method === 'GET') return timerResponse({ ...defaultTimer,
        Id: 'timer', RecordAnyTime: false, Days: ['Tuesday', 'Thursday'] });
      if (path.startsWith('LiveTv/SeriesTimers/timer') || path.startsWith('LiveTv/Timers/timer')) return empty();
      throw new Error('Unexpected request ' + path);
    });
    assert.deepEqual(await session.listChannels!(0, 13), [{ id: channelId, name: 'News', number: '7.2', currentProgramTitle: 'Night Edition' }]);
    const entries = await session.epgGrid!(guideStart, guideEnd, [channelId]);
    assert.deepEqual(entries.map(row => row.id), [programId, 'overlapping']);
    assert.equal(entries[0]?.category, 'sports');
    assert.deepEqual(entries[0]?.indicators, { live: true, premiere: true, new: profile.name !== 'Emby', repeat: false });
    assert.deepEqual(positionPrograms(entries, guideStart, guideEnd).map(row => row.lane), [0, 1]);
    assert.equal(positionPrograms(entries, guideStart, guideEnd)[0]?.left, 0);
    assert.deepEqual(await session.epgGrid!(guideStart, guideEnd, []), []);
    const single = await session.scheduleRecording!({ programId, channelId, series: false, recordAnyTime: true });
    assert.equal(single.timerId, undefined);
    assert.equal(single.utcWindowNotice, false);
    assert.equal(requests.at(-1)?.path, 'LiveTv/Timers');
    const fixed = await session.scheduleRecording!({ programId, channelId, series: true, recordAnyTime: false });
    assert.equal(session.seriesTimeBasis, profile.name === 'MediaManager' ? 'utc' : profile.name === 'Jellyfin' ? 'utc-time' : 'server');
    assert.equal(fixed.utcWindowNotice, profile.name !== 'Emby');
    assert.equal(requests.at(-1)?.path, 'LiveTv/SeriesTimers');
    assert.equal(requests.at(-1)?.body.RecordAnyTime, false);
    assert.equal(requests.at(-1)?.body.StartDate, beforeDst);
    if (profile.name === 'MediaManager') assert.deepEqual(requests.at(-1)?.body.Days, ['Saturday']);
    else assert.equal(requests.at(-1)?.body.Days.length, 7);
    const flexible = await session.scheduleRecording!({ programId, channelId, series: true, recordAnyTime: true });
    assert.equal(flexible.utcWindowNotice, false);
    assert.equal(requests.at(-1)?.body.Days.length, 7);
    assert.equal(requests.at(-1)?.body.PrePaddingSeconds, 37);
    assert.equal(requests.at(-1)?.body.RecordAnyTime, true);
    assert.equal(requests.at(-1)?.body.RecordAnyChannel, false);
    const timers = await session.listRecordingTimers!();
    assert.deepEqual(timers.map(timer => [timer.id, timer.series, timer.startIso]), [
      ['timer', false, '2027-03-27T23:15:00.000Z'], ['timer', true, '2027-03-27T23:15:00.000Z'],
    ]);
    await session.editRecordingTimer!('timer', true, { prePaddingSeconds: 2, postPaddingSeconds: 3, recordAnyTime: false });
    assert.deepEqual(requests.at(-1)?.body.Days, ['Tuesday', 'Thursday']);
    assert.equal(requests.at(-1)?.body.KeepUpTo, 4);
    assert.equal(requests.at(-1)?.body.PostPaddingSeconds, 3);
    await session.cancelRecordingTimer!('timer', true);
    await session.cancelRecordingTimer!('timer', false);
    const cancellations = requests.filter(row => row.method !== 'GET').slice(-2);
    assert.deepEqual(cancellations.map(row => [row.method, row.path]),
      ['LiveTv/SeriesTimers/timer', 'LiveTv/Timers/timer'].map(path => profile.name === 'Emby' ? ['POST', path + '/Delete'] : ['DELETE', path]));
    assert.deepEqual(cancellations.map(row => row.match), profile.name === 'MediaManager' ? ['"schedule,1"', '"schedule,1"'] : [null, null]);
  });

  test(profile.name + ' schedules from recorder defaults and refuses an altered broadcast or stale settings', async () => {
    let defaults = { ...defaultTimer };
    const { session, requests } = await fixture(profile, ({ path, method }) => {
      if (path === 'LiveTv/Timers/Defaults') return Response.json(defaults);
      if (method === 'POST' && path === 'LiveTv/SeriesTimers') return empty();
      throw new Error('Unexpected request ' + path);
    });
    const input = { programId, channelId, series: true, recordAnyTime: false,
      startIso: new Date(beforeDst).toISOString(), endIso: defaultTimer.EndDate };
    const original = await session.recordingDefaults!(input);
    assert.equal(original.prePaddingSeconds, 37);
    assert.equal(original.postPaddingSeconds, 65);
    assert.equal(original.recordNewOnly, true);
    assert.equal(original.keepUpTo, 4);
    assert.equal(original.recordAnyChannel, profile.name === 'Emby' ? undefined : false);
    const options = { defaults: original, changes: { prePaddingSeconds: 30, postPaddingSeconds: 120, keepUpTo: 10,
      recordAnyChannel: profile.name === 'Emby' ? undefined : true, recordNewOnly: false, skipEpisodesInLibrary: false,
      days: original.editableDays ? ['Saturday', 'Sunday'] : undefined } };
    const schedule = () => session.scheduleRecording!({ ...input, options });
    defaults.StartDate = guideStart;
    await assert.rejects(schedule(), /broadcast-changed/);
    defaults = { ...defaultTimer, KeepUpTo: 8 };
    await assert.rejects(schedule(), /broadcast-changed/);
    defaults = { ...defaultTimer, PostPaddingSeconds: 70 };
    await assert.rejects(schedule(), /broadcast-changed/);
    defaults = { ...defaultTimer, ChannelId: 'stale' };
    await assert.rejects(schedule(), /response/);
    assert.ok(requests.every(row => row.method === 'GET'));
    defaults = { ...defaultTimer, ServiceName: 'Latest provider metadata' };
    await schedule();
    const posted = requests.at(-1)!;
    assert.equal(posted.method, 'POST');
    assert.equal(posted.body.ServiceName, defaults.ServiceName);
    assert.equal(posted.body.StartDate, beforeDst);
    assert.equal(posted.body.PrePaddingSeconds, 30);
    assert.equal(posted.body.PostPaddingSeconds, 120);
    assert.equal(posted.body.RecordAnyTime, false);
    assert.equal(posted.body.RecordAnyChannel, profile.name !== 'Emby');
    assert.equal(posted.body.RecordNewOnly, false);
    assert.equal(posted.body.SkipEpisodesInLibrary, false);
    assert.equal(posted.body.KeepUpTo, 10);
    if (profile.name === 'MediaManager') assert.deepEqual(posted.body.Days, ['Sunday', 'Saturday']);
    else assert.equal(posted.body.Days.length, 7);
    if (profile.name === 'Emby') assert.deepEqual(posted.body.ChannelIds, [channelId]);
  });

  test(profile.name + ' merges a timer draft without replacing channel lists, weekdays or simultaneous edits', async () => {
    const saved = { ...defaultTimer, Id: 'timer', RecordAnyChannel: false, RecordAnyTime: false,
      Days: ['Tuesday', 'Thursday'], ProviderData: { key: 'original' },
      ...profile.name === 'Emby' && { ChannelIds: [channelId, 'second-station'] } };
    const { session, requests } = await fixture(profile, ({ path, method }) => {
      if (path === 'LiveTv/Timers' || path === 'LiveTv/SeriesTimers') return Response.json({ Items: [saved] });
      if (path.endsWith('/timer')) return method === 'POST' ? empty() : timerResponse(saved);
      throw new Error('Unexpected request ' + path);
    });
    const [single, expected] = await session.listRecordingTimers!();
    assert.ok(expected?.series && single && !single.series);
    assert.equal(single.recordNewOnly, undefined);
    assert.equal(expected.channelId, channelId);
    assert.equal(expected.recordAnyChannel, profile.name === 'Emby' ? undefined : false);
    assert.equal(expected.recordNewOnly, true);
    assert.equal(expected.skipEpisodesInLibrary, true);
    assert.equal(expected.editableDays, profile.name === 'MediaManager');
    assert.deepEqual(expected.days, profile.name === 'Jellyfin' ? undefined : ['Tuesday', 'Thursday']);
    const edit = { expected, prePaddingSeconds: 37, postPaddingSeconds: 65, keepUpTo: 9, recordAnyTime: true,
      recordNewOnly: false, skipEpisodesInLibrary: false, recordAnyChannel: profile.name === 'Emby' ? undefined : true };
    const write = (change = {}) => session.editRecordingTimer!('timer', true, { ...edit, ...change });
    saved.PostPaddingSeconds = 120;
    saved.ProviderData.key = 'later';
    await write();
    assert.equal(requests.at(-1)?.match, profile.name === 'MediaManager' ? '"schedule,1"' : null);
    assert.deepEqual(requests.at(-1)?.body, { ...saved, KeepUpTo: 9, RecordAnyTime: true,
      RecordNewOnly: false, SkipEpisodesInLibrary: false, RecordAnyChannel: profile.name !== 'Emby' });
    saved.KeepUpTo = 9;
    await write(); // Previous response lost.
    saved.KeepUpTo = 11;
    await assert.rejects(write(), /timer-changed/);
    await assert.rejects(write({ postPaddingSeconds: 180, keepUpTo: 4 }), /timer-changed/);
    saved.KeepUpTo = 4;
    saved.ChannelId = 'changed-station';
    await assert.rejects(write(), /timer-changed/);
    saved.ChannelId = channelId;
    await assert.rejects(write({ expected: single }), /timer-changed/);
    await assert.rejects(write({ recordNewOnly: 'false' }), /response/);
    await assert.rejects(write({ days: [] }), /response/);
    await assert.rejects(write({ days: ['Funday'] }), /response/);
    await assert.rejects(write({ days: ['Tuesday', 'Tuesday'] }), /response/);
    if (profile.name === 'Emby') await assert.rejects(write({ recordAnyChannel: true }), /response/);
    assert.equal(requests.filter(row => row.method === 'POST').length, 2);
    if (profile.name === 'MediaManager') {
      await write({ days: ['Thursday', 'Monday'] });
      assert.deepEqual(requests.at(-1)?.body.Days, ['Monday', 'Thursday']);
      saved.Days = ['Wednesday'];
      await assert.rejects(write({ days: ['Monday'] }), /timer-changed/);
      await write();
      assert.deepEqual(requests.at(-1)?.body.Days, ['Wednesday']);
    } else {
      await assert.rejects(write({ days: ['Monday'] }), /response/);
      await assert.rejects(write({ expected: { ...expected, editableDays: true }, days: ['Monday'] }), /timer-changed/);
      assert.equal(requests.filter(row => row.method === 'POST').length, 2);
    }
  });

  test(profile.name + ' rechecks the confirmation and the latest recorder revision before cancelling a timer', async () => {
    let tag = '"schedule,1"', reject = false;
    const saved = { ...defaultTimer, Id: 'timer', RecordAnyTime: true, RecordAnyChannel: false };
    const { session, requests } = await fixture(profile, ({ path, method, match }) => {
      if (path === 'LiveTv/Timers' || path === 'LiveTv/SeriesTimers') return Response.json({ Items: [saved] });
      if (method === 'GET') return tag ? timerResponse(saved, tag) : Response.json(saved);
      assert.equal(match, profile.name === 'MediaManager' ? tag : null);
      return reject ? new Response(null, { status: 412 }) : empty();
    });
    const [, expected] = await session.listRecordingTimers!();
    assert.ok(expected?.series);
    const cancel = () => session.cancelRecordingTimer!('timer', true, expected);
    const edit = () => session.editRecordingTimer!('timer', true, { expected, prePaddingSeconds: 30, postPaddingSeconds: 65 });
    saved.RecordNewOnly = false;
    await assert.rejects(cancel(), /timer-changed/);
    saved.RecordNewOnly = true;
    if (profile.name === 'MediaManager') {
      for (tag of ['', 'W/"weak"', '*']) {
        await assert.rejects(edit(), /response/);
        await assert.rejects(cancel(), /response/);
      }
      tag = '"current,1"'; reject = true;
      assert.equal(requests.filter(row => row.method !== 'GET').length, 0);
      await assert.rejects(edit(), /timer-changed/);
      await assert.rejects(cancel(), /timer-changed/);
      assert.equal(requests.filter(row => row.method !== 'GET').length, 2);
      tag = '"new,2"'; reject = false;
    }
    await cancel();
    assert.equal(requests.at(-1)?.path, 'LiveTv/SeriesTimers/timer' + (profile.name === 'Emby' ? '/Delete' : ''));
    assert.equal(requests.at(-1)?.method, profile.name === 'Emby' ? 'POST' : 'DELETE');
  });

  test(profile.name + ' preserves signed recorder padding and bounds edits by the current timer and provider', async () => {
    const saved = { ...defaultTimer, Id: 'timer', PrePaddingSeconds: -1200, PostPaddingSeconds: -90 };
    const { session, requests } = await fixture(profile, ({ path, method }) => {
      if (path === 'LiveTv/Timers' || path === 'LiveTv/SeriesTimers') return Response.json({ Items: [saved] });
      if (path.endsWith('/timer')) return method === 'POST' ? empty() : timerResponse(saved);
      throw new Error('Unexpected request ' + path);
    });
    const [single, series] = await session.listRecordingTimers!();
    assert.equal(single?.prePaddingSeconds, -1200);
    assert.equal(single?.keepUpTo, undefined);
    assert.equal(series?.postPaddingSeconds, -90);
    assert.equal(series?.keepUpTo, 4);
    const minimum = profile.name === 'Emby' ? -900 : 0;
    assert.equal(series?.minimumPaddingSeconds, minimum);
    const save = (prePaddingSeconds: number, postPaddingSeconds: number, keepUpTo = 6) =>
      session.editRecordingTimer!('timer', true, { prePaddingSeconds, postPaddingSeconds, keepUpTo });
    await save(-1200, -90);
    assert.equal(requests.at(-1)?.body.KeepUpTo, 6);
    assert.equal(requests.at(-1)?.body.PrePaddingSeconds, -1200);
    await save(minimum, 2147483647, 0);
    assert.equal(requests.at(-1)?.body.PrePaddingSeconds, minimum);
    assert.equal(requests.at(-1)?.body.PostPaddingSeconds, 2147483647);
    await assert.rejects(save(minimum - 1, 0), /response/);
    await assert.rejects(save(0, -1200), /response/);
    await assert.rejects(save(0, 2147483648), /response/);
    await assert.rejects(save(0, 0, -1), /response/);
    await assert.rejects(save(0.5, 1), /response/);
    saved.PrePaddingSeconds = 0;
    await assert.rejects(save(-1200, -90), /response/);
    assert.equal(requests.filter(row => row.method === 'POST').length, 2);
    saved.PostPaddingSeconds = -2147483649;
    await assert.rejects(session.listRecordingTimers!(), /response/);
  });

  test(profile.name + ' links one playable recording to an airing without granting timer controls', async t => {
    const timerId = 'capture-timer', id = '8'.repeat(32);
    const program = { ...defaultTimer, Id: programId, TimerId: timerId, ChannelName: 'Station', Status: 'InProgress' };
    const capture = { ...program, Id: id, Type: 'Recording' };
    let rows: object[] = [capture];
    const { session, requests } = await fixture(profile, ({ path, method, url }) => {
      assert.equal(method, 'GET');
      assert.equal(url.searchParams.get('UserId'), userId);
      if (path === 'LiveTv/Programs/' + programId) return Response.json(program);
      assert.equal(path, 'LiveTv/Recordings');
      assert.equal(url.searchParams.get('IsInProgress'), 'true');
      assert.equal(url.searchParams.get('TimerId'), profile.name === 'Emby' ? timerId : null);
      assert.ok(!url.searchParams.has('StartIndex') && !url.searchParams.has('Limit'));
      return Response.json({ Items: [{ ...capture, Id: '7'.repeat(32), TimerId: 'other' }, ...rows] });
    }, { EnableLiveTvAccess: true, EnableLiveTvManagement: false });
    const hub = createLibraryHub([{ manifest: { id: 'watch-test', name: 'Guide', version: '1.0.0', slot: 'source',
      sourceCapabilities: ['liveTvDvr', 'playback'] }, connect: async () => session }], '1');
    t.after(() => hub.close());
    const { slotId } = await hub.connectSlot({ pluginId: 'watch-test', values: {}, deviceId: 'A' });
    const airing = await session.programDetails!(programId);
    const resolve = () => hub.recordingForProgram(slotId, airing);
    const linked = await resolve();
    assert.ok(linked?.inProgress && linked.canPlay && linked.hasVideoDetails);
    assert.deepEqual([linked.id, linked.timerId], [id, timerId]);
    await assert.rejects(hub.activeRecordingTimer(slotId, id, timerId), /forbidden/);
    for (const change of [{ Status: 'Completed' }, { PlayAccess: 'None' }, { Type: 'Program' }, { ChannelId: 'other' },
      { EndDate: guideEnd }, { StartDate: guideStart }, { ProgramId: 'other' }, { TimerId: 'other' }]) {
      rows = [{ ...capture, ...change }];
      assert.equal(await resolve(), undefined);
    }
    rows = [capture, { ...capture, Id: '6'.repeat(32) }];
    assert.equal(await resolve(), undefined);
    rows = [capture];
    program.TimerId = 'replacement';
    const count = requests.length;
    assert.equal(await resolve(), undefined);
    assert.deepEqual(requests.slice(count).map(row => row.path), ['LiveTv/Programs/' + programId]);
    program.StartDate = guideStart;
    await assert.rejects(resolve(), /broadcast-changed/);
  });

  test(profile.name + ' rechecks the recording, its airing and the active timer before cancellation', async t => {
    const timer = { ...defaultTimer, Id: 'capture-timer', Status: 'InProgress' };
    const recording = { Id: '8'.repeat(32), Name: 'Series', EpisodeTitle: timer.Name, Type: 'Recording',
      Status: timer.Status, TimerId: timer.Id, StartDate: timer.StartDate, EndDate: timer.EndDate, PlayAccess: 'None' };
    const { session, requests } = await fixture(profile, ({ path, method, match }) => {
      if (path === 'LiveTv/Recordings') return Response.json({ Items: [recording] });
      if (path === 'LiveTv/Recordings/' + recording.Id) return Response.json(recording);
      if (path === 'LiveTv/Recordings/' + timer.ProgramId) return Response.json({
        ...recording, Id: timer.ProgramId, Type: 'Program', MediaType: 'Video', IsRecording: true,
      });
      if (path === 'LiveTv/Timers/' + timer.Id && method === 'GET') return timerResponse(timer);
      assert.equal(path, 'LiveTv/Timers/' + timer.Id + (profile.name === 'Emby' ? '/Delete' : ''));
      assert.equal(method, profile.name === 'Emby' ? 'POST' : 'DELETE');
      assert.equal(match, profile.name === 'MediaManager' ? '"schedule,1"' : null);
      return empty();
    });
    const hub = createLibraryHub([{ manifest: { id: 'capture-test', name: 'Guide', version: '1.0.0', slot: 'source',
      sourceCapabilities: ['liveTvDvr', 'manageRecordings', 'playback'] }, connect: async () => session }], '1');
    t.after(() => hub.close());
    const { slotId } = await hub.connectSlot({ pluginId: 'capture-test', values: {}, deviceId: 'A' });
    const { entries } = await hub.recordings(slotId);
    assert.equal(entries.length, 1);
    const [row] = entries;
    assert.ok(row?.inProgress && row.timerId);
    assert.equal(row.episodeTitle, timer.Name);
    assert.equal(row.canPlay, false);
    const expected = await hub.activeRecordingTimer(slotId, row.id, row.timerId);
    assert.equal(expected.recordingId, recording.Id);
    assert.equal(expected.canEdit, false);
    const cancel = () => hub.cancelRecordingTimer(slotId, timer.Id, false, expected);
    await assert.rejects(hub.activeRecordingTimer(slotId, timer.ProgramId, timer.Id), /timer-changed/);
    await assert.rejects(session.cancelRecordingTimer!(timer.Id, false, { ...expected, recordingId: timer.ProgramId }), /timer-changed/);
    for (const type of ['Program', 'TvChannel', 'Folder', 'Video', '']) {
      recording.Type = type;
      assert.equal((await session.listRecordings!()).entries[0]?.timerId, undefined);
      await assert.rejects(cancel(), /timer-changed/);
    }
    recording.Type = 'Recording';
    Object.assign(recording, { ChannelId: 'other' });
    await assert.rejects(cancel(), /timer-changed/);
    Object.assign(recording, { ChannelId: timer.ChannelId, ProgramId: 'other' });
    await assert.rejects(cancel(), /timer-changed/);
    Object.assign(recording, { ProgramId: timer.ProgramId });
    await assert.rejects(hub.editRecordingTimer(slotId, timer.Id, false,
      { prePaddingSeconds: 30, postPaddingSeconds: 70, expected }), /timer-changed/);
    recording.TimerId = 'other-timer';
    await assert.rejects(cancel(), /timer-changed/);
    await assert.rejects(hub.activeRecordingTimer(slotId, row.id, row.timerId), /timer-changed/);
    recording.TimerId = timer.Id;
    recording.EndDate = guideEnd;
    await assert.rejects(cancel(), /timer-changed/);
    recording.EndDate = timer.EndDate;
    recording.Status = 'Completed';
    await assert.rejects(cancel(), /timer-changed/);
    recording.Status = timer.Status;
    timer.Status = 'Completed';
    await assert.rejects(cancel(), /timer-changed/);
    timer.Status = 'InProgress';
    assert.equal(requests.filter(row => row.method !== 'GET').length, 0);
    await cancel();
    assert.equal(requests.filter(row => row.method !== 'GET').length, 1);
  });

  test(profile.name + ' follows server-capped pages before matching timers and advances past filtered archives', async () => {
    const capture = { ...defaultTimer, Id: '8'.repeat(32), Type: 'Recording', TimerId: 'target', Status: 'InProgress' };
    const other = { ...capture, Id: '7'.repeat(32), TimerId: 'other' };
    const archive = { Id: '9'.repeat(32), Name: 'Film', Type: 'Movie' };
    let mode = '';
    const { session } = await fixture(profile, ({ url, path, method }) => {
      assert.equal(method, 'GET');
      if (path === 'LiveTv/Programs/' + programId) return Response.json({ ...capture, Id: programId, Type: 'Program' });
      if (path === 'LiveTv/Channels/' + channelId) return Response.json({ Id: channelId, Name: 'Station' });
      assert.equal(path, 'LiveTv/Recordings');
      const offset = Number(url.searchParams.get('StartIndex'));
      const active = url.searchParams.get('IsInProgress') === 'true';
      const rows = active ? [other, capture] : [other, capture, archive];
      if (!active && mode === 'gap' && offset === 2) return Response.json({ Items: [], TotalRecordCount: rows.length });
      if (active && offset === 1) {
        if (mode === 'stuck') return Response.json({ Items: [other], TotalRecordCount: 2 });
        if (mode === 'empty') return Response.json({ Items: [], TotalRecordCount: 2 });
      }
      return Response.json({ Items: rows.slice(offset, offset + 1), TotalRecordCount: rows.length,
        StartIndex: offset > 0 && mode === 'rewind' ? 0 : offset });
    }, { EnableLiveTvAccess: true, EnableLiveTvManagement: false });
    const airing = await session.programDetails!(programId);
    assert.equal(airing.channel.name, 'Station');
    const find = () => session.recordingForProgram!(airing);
    assert.equal((await find())?.id, capture.Id);
    const first = await session.listRecordings!(0, 3);
    assert.deepEqual(first.entries.map(row => row.id), [other.Id, capture.Id]);
    assert.equal(first.next, 1);
    mode = 'gap';
    await assert.rejects(session.listRecordings!(first.next, 3), /response/);
    mode = '';
    const second = await session.listRecordings!(first.next, 3);
    assert.deepEqual(second.entries.map(row => row.id), [archive.Id]);
    assert.equal(second.next, null);
    other.TimerId = capture.TimerId;
    assert.equal(await find(), undefined);
    for (mode of ['stuck', 'empty', 'rewind']) await assert.rejects(find(), /response/);
  });

  test(profile.name + ' merges active and archived recordings without shifting the server cursor', async () => {
    const active = { Id: '8'.repeat(32), Name: 'In progress', Type: 'Video',
      RunTimeTicks: 900000000, UserData: { PlaybackPositionTicks: 450000000 } };
    const previous = { Id: '9'.repeat(32), Name: 'Highlights', Type: 'Episode', UserData: { PlaybackPositionTicks: 150000000 } };
    const hidden = { Id: '7'.repeat(32), Name: 'Blocked', Type: 'Movie', PlayAccess: 'None' };
    const { session } = await fixture(profile, ({ path, url }) => {
      assert.equal(path, 'LiveTv/Recordings');
      assert.equal(url.searchParams.get('UserId'), userId);
      if (url.searchParams.get('IsInProgress') === 'true') return Response.json({ Items: [active] });
      assert.equal(url.searchParams.get('Limit'), '3');
      const offset = Number(url.searchParams.get('StartIndex'));
      return Response.json({ Items: [previous, active, hidden].slice(offset, offset + 3), TotalRecordCount: 3 });
    });
    const first = await session.listRecordings!(0, 2);
    assert.ok(first.entries.every(row => row.hasVideoDetails));
    assert.equal(first.entries[0]!.duration, 0);
    assert.deepEqual(first.entries.map(row => [row.id, row.inProgress, row.canPlay, row.position]),
      [[active.Id, true, true, 0], [previous.Id, false, true, 15]]);
    assert.equal(first.next, 2);
    const second = await session.listRecordings!(first.next, 2);
    assert.equal(second.next, null);
    assert.deepEqual(second.entries.map(row => [row.id, row.canPlay]), [[hidden.Id, false]]);
  });

  test(profile.name + ' drains a retired tuner offer or allocation and releases exactly its own handle',
    { timeout: 10000 }, async t => {
    for (const phase of ['offer', 'auto-opened', 'opening', 'profile-lock', 'release']) {
      const received = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
      const owner = new AbortController(), closed: string[] = [];
      const acquired = { Id: sourceId, LiveStreamId: liveId, RequiresClosing: true, TranscodingUrl: '/Videos/live/master.m3u8' };
      let opens = 0;
      const { session } = await fixture(profile, async ({ path, url, signal }) => {
        const offer = path === 'Items/' + channelId + '/PlaybackInfo';
        if (offer || path === 'LiveStreams/Open') {
          if (!offer) opens++;
          if (offer === (phase !== 'opening' && phase !== 'release')) {
            received.resolve();
            await finish.promise;
            assert.ok(!signal?.aborted, 'The reply can carry a live handle');
          }
          return Response.json(offer ? { PlaySessionId: playId, MediaSources: [phase === 'auto-opened' ? acquired :
            { Id: channelId, RequiresOpening: true, OpenToken: 'own', SupportsTranscoding: true }] } : { MediaSource: acquired });
        }
        if (path === 'LiveStreams/Close') { closed.push(url.searchParams.get('LiveStreamId')!); return empty(); }
        if (path === 'Sessions/Logout') return empty();
        assert.fail('Unexpected request ' + path);
      });
      const { hub, slotId } = await isolatedGuide(session);
      t.after(() => { finish.resolve(); return hub.close(); });
      const opening = hub.prepareLiveChannel(slotId, channelId, ['application/vnd.apple.mpegurl'], false, owner.signal);
      await Promise.race([received.promise, opening.then(() => assert.fail('Unexpected playback'))]);
      if (phase === 'profile-lock') {
        await hub.lockProfiles();
        assert.equal(await hub.unlockProfile(slotId, '7412'), 'accepted');
        assert.equal(owner.signal.aborted, false);
      } else if (phase === 'release') {
        await hub.release();
        assert.equal(owner.signal.aborted, false);
      } else owner.abort();
      finish.resolve();
      await assert.rejects(opening, error => {
        if (phase === 'profile-lock' || phase === 'release') {
          return !owner.signal.aborted && error instanceof Error && error.message === 'request'
            && error.cause instanceof Error && error.cause.name === 'AbortError';
        }
        return owner.signal.aborted && error === owner.signal.reason;
      }, phase);
      await hub.release();
      assert.equal(opens, Number(phase === 'opening' || phase === 'release'), phase);
      assert.deepEqual(closed, phase === 'offer' || phase === 'profile-lock' ? [] : [liveId], phase);
    }
  });

  test(profile.name + ' picks one compatible live offer before opening and never retunes after an ambiguous failure', async () => {
    const direct = { Id: '7'.repeat(32), RequiresOpening: true, OpenToken: 'direct', SupportsDirectStream: true };
    const own = { Id: channelId, RequiresOpening: true, OpenToken: 'own', SupportsTranscoding: true };
    const alternate = { Id: '8'.repeat(32), RequiresOpening: true, OpenToken: 'alternate', SupportsTranscoding: true };
    const unsupported = { Id: '9'.repeat(32), SupportsDirectStream: true, DirectStreamUrl: '/Videos/raw.ts?label=.m3u8', Container: 'ts' };
    const acquired = { Id: sourceId, LiveStreamId: liveId, RequiresClosing: true, TranscodingUrl: '/Videos/live/master.m3u8' };
    let offers: object[] = [], conflict = false, busy = false;
    const opens: string[] = [], closed: string[] = [];
    const { session } = await fixture(profile, ({ path, url, body }) => {
      if (path === 'Items/' + channelId + '/PlaybackInfo') return busy ? new Response(null, { status: 409 })
        : Response.json({ PlaySessionId: playId, MediaSources: offers });
      if (path === 'LiveStreams/Open') {
        opens.push(body.OpenToken);
        if (conflict) return new Response(null, { status: 409 });
        return Response.json({ MediaSource: acquired });
      }
      if (path === 'LiveStreams/Close') { closed.push(url.searchParams.get('LiveStreamId')!); return empty(); }
      if (path === 'Sessions/Logout') return empty();
      assert.fail('Unexpected request ' + path);
    });
    const prepare = (decoder = false) => session.prepareLiveChannel!(channelId, ['application/vnd.apple.mpegurl'], decoder);
    const stop = async (decoder = false) => {
      const stream = await prepare(decoder);
      await session.update!(stream.id, 'stop', 0, true);
      return stream;
    };
    offers = [{ ...direct, OpenToken: '' }, unsupported, alternate, direct, own];
    assert.equal((await stop()).mediaSourceId, sourceId);
    assert.deepEqual(opens, [profile.name === 'Emby' ? 'direct' : 'own']);
    offers = [unsupported, alternate, direct];
    assert.equal((await stop(true)).mediaSourceId, unsupported.Id);
    assert.equal(opens.length, 1);
    assert.equal((await stop()).mediaSourceId, sourceId);
    assert.equal(opens.at(-1), 'direct');
    offers = [own, acquired, direct];
    assert.equal((await stop()).mediaSourceId, sourceId);
    assert.equal(opens.length, 2);
    assert.deepEqual(closed, [liveId, liveId, liveId]);
    offers = [alternate, direct];
    conflict = true;
    await assert.rejects(prepare(), /tuner-busy/);
    assert.equal(opens.length, 3);
    assert.equal(opens.at(-1), 'direct');
    busy = true;
    await assert.rejects(prepare(), /tuner-busy/);
    assert.equal(opens.length, 3);
    assert.equal(closed.length, 3);
    await session.signOut();
  });

  test(profile.name + ' preserves signed channel URLs and closes only the acquired lease after a failed negotiation', async t => {
    let query = '?sig=one%20two&a=%2f&a=~&policy=%2B', claimed = true, opened = false;
    let code: string | undefined;
    const closed: string[] = [];
    const { session, prefix } = await fixture(profile, ({ path, url, method }) => {
      const source = { Id: sourceId, LiveStreamId: liveId, RequiresClosing: claimed,
        TranscodingUrl: '/Videos/channel/master.m3u8' + query, TranscodingSubProtocol: 'hls' };
      if (path === 'Items/' + channelId + '/PlaybackInfo') return Response.json(opened
        ? { PlaySessionId: playId, MediaSources: [{ RequiresOpening: true, OpenToken: 'grant' }] }
        : { PlaySessionId: playId, MediaSources: [source], ErrorCode: code });
      if (path === 'LiveStreams/Open') return Response.json({ MediaSource: source, ErrorCode: code });
      if (path === 'LiveStreams/Close') {
        assert.equal(method, 'POST');
        closed.push(url.searchParams.get('LiveStreamId')!);
        return empty();
      }
      if (path === 'Sessions/Logout') return empty();
      throw Error('Unexpected request ' + path);
    });
    t.after(() => session.signOut());
    const tune = () => session.prepareLiveChannel!(channelId, ['application/vnd.apple.mpegurl'], false);
    const signed = await tune();
    assert.equal(signed.url, 'https://guide.invalid' + prefix + 'Videos/channel/master.m3u8' + query);
    await session.update!(signed.id, 'stop', 0, true);
    query = '?a=one%20two&a=%2f&MediaSourceId=' + sourceId;
    const plain = await tune();
    assert.ok(new URL(plain.url).search.startsWith(query + '&'));
    assert.equal(new URL(plain.url).searchParams.get('LiveStreamId'), liveId);
    await session.update!(plain.id, 'stop', 0, true);
    assert.deepEqual(closed, [liveId, liveId]);
    for (opened of [false, true]) {
      let count = closed.length;
      for (code of ['RateLimitExceeded', 'PlanLimitExceeded', 'NotAllowed', 'NoCompatibleStream']) {
        await assert.rejects(tune, code === 'NotAllowed' ? /forbidden/ : code === 'NoCompatibleStream' ? /unsupported/ : /playback-limit/);
        assert.equal(closed.length, ++count);
      }
      code = undefined;
      for (query of ['?MediaSourceId=other', '?PlaySessionId=other', '?LiveStreamId=other',
        '?LiveStreamId=' + liveId + '&livestreamid=other', '?sig=signature&PLAYSESSIONID=other']) {
        await assert.rejects(tune, /response/);
        assert.equal(closed.length, ++count);
      }
      claimed = false;
      await assert.rejects(tune, /response/);
      assert.equal(closed.length, count);
      claimed = true;
    }
    assert.ok(closed.every(id => id === liveId));
  });

  test(profile.name + ' inspects input tracks without confusing them with selectable decoder streams', async t => {
    const stream = (Codec: string, index: number) => ({ Id: sourceId, LiveStreamId: liveId, Path: 'private-tuner',
      MediaStreams: [{ Type: 'Video', Codec, Index: 0, Width: 1920, Height: 1080 },
        { Type: 'Audio', Index: index, Language: 'fra', Codec: 'ac3', Channels: 6, DeliveryUrl: 'private-audio' },
        { Type: 'Subtitle', Codec: 'dvbsub', Language: 'eng', Index: index + 1 },
        { Type: 'Audio', Codec: 'aac', IsExternal: true, Index: 33 }, { Type: 'Video', Index: -1 }, null] });
    const { session, requests } = await fixture(profile, ({ path }) => {
      if (path === 'Items/' + channelId + '/PlaybackInfo') return Response.json({ PlaySessionId: playId,
        MediaSources: [{ ...stream('mpeg2video', 11), RequiresClosing: true, TranscodingUrl: '/Videos/channel/master.m3u8' }] });
      if (path === 'LiveStreams/MediaInfo') return Response.json({ ...stream('hevc', 21), LiveStreamId: liveId.toUpperCase() });
      if (path === 'Sessions/Playing/Stopped' || path === 'Sessions/Logout') return empty();
      throw Error('Unexpected request ' + path);
    });
    t.after(() => session.signOut());
    const tuned = await session.prepareLiveChannel!(channelId, ['application/vnd.apple.mpegurl'], false);
    assert.equal(await session.liveMedia!(tuned.id), undefined);
    await session.beginLiveStreamRead!(tuned.id);
    assert.equal(await session.liveMedia!('unknown'), undefined);
    const [first, second] = await Promise.all([session.liveMedia!(tuned.id), session.liveMedia!(tuned.id)]);
    const snapshot = profile.name === 'Emby';
    assert.ok(first);
    assert.deepEqual(first, second);
    assert.deepEqual([first.videoCodec, first.width, first.height], [snapshot ? 'mpeg2video' : 'hevc', 1920, 1080]);
    assert.deepEqual(first.tracks.map(row => [row.index, row.kind, row.language, row.codec]), [
      [snapshot ? 11 : 21, 'audio', 'fra', 'ac3'], [snapshot ? 12 : 22, 'subtitle', 'eng', 'dvbsub'],
    ]);
    assert.equal(JSON.stringify(first).includes('private-'), false);
    assert.deepEqual(tuned.audioIndices, []);
    assert.deepEqual(tuned.subtitleIndices, []);
    assert.deepEqual(await session.liveMedia!(tuned.id), first);
    const probes = requests.filter(row => row.path === 'LiveStreams/MediaInfo');
    assert.deepEqual(probes.map(row => [row.method, row.body]), snapshot ? [] : [['POST', { LiveStreamId: liveId }]]);
    await session.update!(tuned.id, 'stop', 0, true);
    assert.equal(await session.liveMedia!(tuned.id), undefined);
    assert.equal(requests.filter(row => row.path.endsWith('/PlaybackInfo')).length, 1);
  });

  test(profile.name + ' cleans up only the current encoder if live stop fails after reading the channel', async t => {
    let status = 503, play = playId, transcode = true, embeddedHandle = false;
    const { session, requests } = await fixture(profile, ({ path, method, url, body }) => {
      if (path === 'Items/' + channelId + '/PlaybackInfo') return Response.json({ PlaySessionId: play, MediaSources: [{
        Id: sourceId, ...(!embeddedHandle && { LiveStreamId: liveId, RequiresClosing: true }),
        ...(transcode ? { TranscodingUrl: '/Videos/channel/master.m3u8' + (embeddedHandle ? '?LiveStreamId=foreign' : '') }
          : { DirectStreamUrl: '/Videos/channel/live.m3u8' }),
      }] });
      if (path === 'Sessions/Playing') return empty();
      if (path === 'Sessions/Playing/Stopped') {
        assert.deepEqual([body.PlaySessionId, body.LiveStreamId], [play, liveId]);
        return new Response(null, { status });
      }
      if (path === 'Videos/ActiveEncodings') {
        assert.equal(method, 'DELETE');
        assert.equal(url.searchParams.get(profile.name === 'Emby' ? 'PlaySessionId' : 'playSessionId'), play);
        assert.equal(url.searchParams.get(profile.name === 'Emby' ? 'DeviceId' : 'deviceId'), 'tv-test');
        return empty();
      }
      if (path === 'Sessions/Logout') return empty();
      throw Error('Unexpected request ' + path);
    });
    t.after(() => session.signOut());
    const prepare = () => session.prepareLiveChannel!(channelId, ['application/vnd.apple.mpegurl'], false);
    for (const [index, scenario] of ['started', 'read', 'denied', 'direct'].entries()) {
      status = scenario === 'denied' ? 403 : 503;
      play = String(index + 5).repeat(32);
      transcode = scenario !== 'direct';
      const stream = await prepare();
      const query = new URL(stream.url).searchParams;
      assert.equal(query.get('PlaySessionId'), transcode ? play : null);
      assert.equal(query.get('MediaSourceId'), transcode ? sourceId : null);
      if (scenario === 'read') await session.beginLiveStreamRead!(stream.id);
      else await session.update!(stream.id, 'start', 0, false);
      const first = requests.length;
      await assert.rejects(session.update!(stream.id, 'stop', 0, true), status === 403 ? /forbidden/ : /request/);
      await session.update!(stream.id, 'stop', 0, true);
      assert.deepEqual(requests.slice(first).map(row => row.path), ['Sessions/Playing/Stopped',
        ...(scenario === 'started' || scenario === 'read' ? ['Videos/ActiveEncodings'] : [])]);
      if (scenario === 'started' || scenario === 'read') {
        const cleanup = requests.at(-1)!;
        assert.equal(cleanup.method, 'DELETE');
        assert.deepEqual(Object.fromEntries(cleanup.url.searchParams), profile.name === 'Emby'
          ? { DeviceId: 'tv-test', PlaySessionId: play } : { deviceId: 'tv-test', playSessionId: play });
      }
    }
    embeddedHandle = transcode = true;
    await assert.rejects(prepare(), /response/);
    assert.ok(!requests.some(row => row.path === 'LiveStreams/Close'));
  });

  test(profile.name + ' binds a channel to its opened source and releases exactly one tuner lease', async () => {
    let badUrl = false, conflict = false;
    const { session, requests, prefix } = await fixture(profile, ({ path, method, body, url }) => {
      if (path === 'Items/' + channelId + '/PlaybackInfo') {
        assert.ok(!body.MediaSourceId && !url.searchParams.has('MediaSourceId'));
        assert.equal(body.DeviceProfile.TranscodingProfiles[0].Protocol, 'hls');
        return Response.json({ PlaySessionId: playId, MediaSources: [{ Id: 'candidate', RequiresOpening: true, OpenToken: 'opaque+token' }] });
      }
      if (path === 'LiveStreams/Open') {
        assert.equal(body.OpenToken, 'opaque+token');
        assert.equal(profile.name === 'Emby' ? url.searchParams.get('PlaySessionId') : body.PlaySessionId, playId);
        if (conflict) return new Response(null, { status: 409 });
        return Response.json({ MediaSource: { Id: sourceId, LiveStreamId: liveId, RequiresClosing: true, SupportsTranscoding: true,
          TranscodingUrl: badUrl ? 'https://outside.invalid/live.m3u8' : '/Videos/channel/master.m3u8', TranscodingSubProtocol: 'hls' } });
      }
      if (path === 'LiveStreams/Close') { assert.equal(url.searchParams.get('LiveStreamId'), liveId); return empty(); }
      if (path === 'Videos/ActiveEncodings') { assert.equal(method, 'DELETE'); return empty(); }
      if (path.startsWith('Sessions/Playing')) {
        assert.deepEqual([body.ItemId, body.MediaSourceId, body.PlaySessionId, body.LiveStreamId, body.CanSeek], [channelId, sourceId, playId, liveId, false]);
        if (profile.name === 'MediaManager') assert.equal(body.PlaylistItemId, playId);
        return empty();
      }
      if (path === 'Sessions/Logout') return empty();
      throw new Error('Unexpected request ' + path);
    });
    const prepare = () => session.prepareLiveChannel!(channelId, ['application/vnd.apple.mpegurl'], false);
    const stream = await prepare(), url = new URL(stream.url);
    assert.equal(url.pathname, prefix + 'Videos/channel/master.m3u8');
    assert.equal(url.searchParams.get('LiveStreamId'), liveId);
    assert.equal(url.searchParams.get(profile.name === 'Emby' ? 'api_key' : 'ApiKey'), 'test-token');
    assert.equal(url.searchParams.has(profile.name === 'Emby' ? 'ApiKey' : 'api_key'), false);
    assert.equal(stream.isLive, true);
    for (const event of ['start', 'progress', 'stop', 'stop'] as const) await session.update!(stream.id, event, 0, false);
    assert.equal(requests.filter(row => row.path === 'Sessions/Playing/Stopped').length, 1);
    assert.equal(requests.filter(row => row.path === 'LiveStreams/Close').length, 0);
    assert.equal(requests.filter(row => row.path === 'Videos/ActiveEncodings').length, 0);
    await prepare();
    await session.update!(stream.id, 'stop', 0, true);
    assert.equal(requests.filter(row => row.path === 'LiveStreams/Close').length, 1);
    await prepare();
    session.beginLiveStreamRead!(stream.id);
    await session.update!(stream.id, 'stop', 0, true);
    assert.equal(requests.filter(row => row.path === 'Sessions/Playing/Stopped').length, 2);
    assert.equal(requests.filter(row => row.path === 'LiveStreams/Close').length, 1);
    badUrl = true;
    await assert.rejects(prepare, /response/);
    assert.equal(requests.filter(row => row.path === 'LiveStreams/Close').length, 2);
    badUrl = false; conflict = true;
    await assert.rejects(prepare, /tuner-busy/);
    conflict = false;
    await prepare();
    await session.signOut();
    assert.equal(requests.filter(row => row.path === 'LiveStreams/Close').length, 3);
    assert.equal(requests.at(-1)?.path, 'Sessions/Logout');
  });
}

test('Jellyfin remembers a missing live inspection route only for that lease and rejects stale or unauthorized probes', async t => {
  let state = 'missing', signal: AbortSignal | undefined;
  let release!: (response: Response) => void, entered!: () => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const { session, requests } = await fixture({ name: 'Jellyfin', connect: jellyfin }, request => {
    if (request.path === 'Items/' + channelId + '/PlaybackInfo') return Response.json({
      PlaySessionId: playId, MediaSources: [{ Id: sourceId, LiveStreamId: liveId, RequiresClosing: true,
        DirectStreamUrl: '/Videos/channel/master.m3u8', MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'av1' }] }],
    });
    if (request.path === 'LiveStreams/MediaInfo') {
      if (state === 'missing') return new Response(null, { status: 404 });
      if (state === 'denied') return new Response(null, { status: 403 });
      if (state === 'wrong') return Response.json({ Id: 'different', MediaStreams: [] });
      entered();
      signal = request.signal;
      return pending;
    }
    if (request.path === 'Sessions/Playing/Stopped' || request.path === 'Sessions/Logout') return empty();
    throw Error('Unexpected request ' + request.path);
  });
  t.after(() => session.signOut());
  const open = async () => {
    const stream = await session.prepareLiveChannel!(channelId, ['application/vnd.apple.mpegurl'], false);
    await session.beginLiveStreamRead!(stream.id);
  };
  await open();
  for (let i = 0; i < 2; i++) assert.equal((await session.liveMedia!(playId))?.videoCodec, 'av1');
  assert.equal(requests.filter(row => row.path === 'LiveStreams/MediaInfo').length, 1);
  await session.update!(playId, 'stop', 0, true);
  await open();
  state = 'denied';
  await assert.rejects(session.liveMedia!(playId), /forbidden/);
  state = 'wrong';
  await assert.rejects(session.liveMedia!(playId), /response/);
  state = 'late';
  const old = session.liveMedia!(playId);
  await started;
  await session.update!(playId, 'stop', 0, true);
  assert.equal(signal?.aborted, true);
  await open();
  release(Response.json({ Id: sourceId, MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'old' }] }));
  assert.equal(await old, undefined);
  await session.update!(playId, 'stop', 0, true);
});

test('guide placements sort ties deterministically, clip windows and retain navigation time across lanes and gaps', () => {
  const row = (id: string, a: number, b: number) => ({ id, channelId, title: id,
    startIso: new Date(Date.parse(guideStart) + a * 60000).toISOString(),
    endIso: new Date(Date.parse(guideStart) + b * 60000).toISOString() });
  const input = [row('late', 135, 205), row('b', 60, 120), row('a', 60, 120), row('short', 60, 65),
    row('early', -30, 60), row('invalid', 81, 80), row('empty', 180, 185)];
  const cells = positionPrograms(input, guideStart, guideEnd);
  assert.deepEqual(cells.map(cell => [cell.program.id, cell.lane]), [['early', 0], ['short', 0], ['a', 1], ['b', 2], ['late', 0]]);
  assert.equal(input[0]?.id, 'late');
  assert.equal(cells.at(-1)?.width, 25);
  const crowded = positionPrograms([...input, row('next', 66, 67), row('later', 92, 93)], guideStart, guideEnd);
  const grouped = groupGuidePrograms(crowded, guideTicks(guideStart, guideEnd), 960);
  assert.equal(grouped.lanes, 2, 'Removing short broadcasts also frees their original lanes');
  assert.deepEqual(grouped.cells.filter(cell => cell.brief).map(cell => [cell.program.id, cell.brief?.count]),
    [['short', 2], ['later', 1]]);
  assert.deepEqual(grouped.cells.filter(cell => !cell.brief).map(cell => cell.lane), [0, 0, 1, 0]);
  assert.equal(grouped.cells.find(cell => cell.brief)?.width, 100 / 6);
  assert.ok(crowded.some(cell => cell.program.id === 'next'), 'The slot dialog retains the full schedule');
  for (const [minute, id] of [[60, 'short'], [65, 'a'], [121, 'a'], [133, 'late']] as const) {
    assert.equal(adjacentProgram(cells, Date.parse(guideStart) + minute * 60000)?.program.id, id);
  }
  const program = { ...input[0]!, category: 'news' as const, recording: true, indicators: { live: true, new: true, premiere: true } };
  assert.deepEqual(programTags(program), ['library:programNews', 'library:programLive', 'library:recordingActive']);
  assert.deepEqual(programTags(program, { live: false }), ['library:programNews', 'library:programPremiere', 'library:recordingActive']);
});

test('recording forms accept exact signed integer drafts and disallow implicit coercion', () => {
  for (const draft of ['', ' ', '-', '0e4', '2.5', '+1', '2147483648', '-901']) assert.equal(validTimerValue(draft, -900), false);
  assert.ok(validTimerValue('-900', -900));
  assert.ok(validTimerValue('-1', 0, -1));
  assert.ok(!validTimerValue('-1', 0, -2));
  assert.ok(validTimerValue('2147483647', 0));
});

test('recording weekdays use local calendar names without applying a time zone shift', () => {
  assert.equal(recordingDays(['Wednesday'], 'de-DE', 'Täglich'), 'Mittwoch');
  assert.equal(recordingDays(['Tuesday', 'Thursday'], 'en-US', 'Every day'), 'Tue · Thu');
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  assert.equal(recordingDays(days, 'zh-CN', '每天'), '每天');
});

test('guide day navigation spans both daylight-saving transitions in the device zone', () => {
  const timezone = process.env.TZ;
  try {
    process.env.TZ = 'Europe/Berlin';
    const spring = guideWindow(Date.parse('2027-03-28T18:00:00Z'), true);
    const fall = guideWindow(Date.parse('2027-10-31T18:00:00Z'), true);
    assert.equal(guideTicks(spring.startIso, spring.endIso).length, 46);
    assert.equal(guideTicks(fall.startIso, fall.endIso).length, 50);
    assert.ok(offsetChanges(fall.startIso, fall.endIso));
    assert.ok(offsetChanges(spring.startIso, spring.endIso));
    assert.equal(offsetChanges('2027-10-31T02:00:00Z', '2027-10-31T05:00:00Z'), false);
    assert.deepEqual(spring, { startIso: '2027-03-27T23:00:00.000Z', endIso: '2027-03-28T22:00:00.000Z' });
    assert.deepEqual(fall, { startIso: '2027-10-30T22:00:00.000Z', endIso: '2027-10-31T23:00:00.000Z' });
    for (const range of [spring, fall]) {
      const start = Date.parse(range.startIso);
      const previous = start - 86400000;
      const calendar = guideDates({ startIso: new Date(previous).toISOString(),
        endIso: new Date(Date.parse(range.endIso) + 86400000).toISOString() },
      previous + 18 * 3600000, new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium' }));
      assert.deepEqual(calendar.choices.map(row => +row.value), [previous, start, Date.parse(range.endIso)]);
      assert.equal(new Date(calendar.resolve(String(start))!).getHours(), 18);
      assert.equal(calendar.resolve(calendar.value), undefined);
      assert.equal(calendar.resolve('0'), undefined);
    }
  } finally { if (timezone === undefined) delete process.env.TZ; else process.env.TZ = timezone; }
});

test('live TV policy survives restore and the host rejects writes from a read-only slot', async () => {
  const { session, context } = await fixture(profiles[0]!, () => { throw new Error('Unexpected network request'); },
    { EnableLiveTvAccess: true, EnableLiveTvManagement: false });
  assert.equal(session.scheduleRecording, undefined);
  assert.equal(session.recordingDefaults, undefined);
  const restored = await restoreMediaManager(context);
  assert.ok(restored.listChannels);
  assert.equal(restored.scheduleRecording, undefined);
  assert.equal(restored.recordingDefaults, undefined);
  assert.equal(restored.recordingTimer, undefined);
  const plugin: SourcePlugin = { manifest: { id: 'guide-test', name: 'Guide', version: '1.0.0', slot: 'source',
    sourceCapabilities: ['liveTvDvr', 'manageRecordings', 'playback'] }, connect: async () => restored };
  const hub = createLibraryHub([plugin], '1');
  const slot = await hub.connectSlot({ pluginId: 'guide-test', values: {}, deviceId: 'A' });
  assert.ok(slot.capabilities.includes('liveTvDvr'));
  assert.ok(!slot.capabilities.includes('manageRecordings'));
  await assert.rejects(hub.cancelRecordingTimer(slot.slotId, 'test', true), /forbidden/);
  await assert.rejects(hub.recordingDefaults(slot.slotId, { programId, channelId, series: true, recordAnyTime: true }), /forbidden/);
  const denied = await fixture(profiles[0]!, () => empty(), { EnableLiveTvAccess: false, EnableLiveTvManagement: false });
  assert.equal(denied.session.prepareLiveChannel, undefined);
  assert.equal(denied.session.listChannels, undefined);
  assert.equal(denied.session.listFavoriteChannels, undefined);
  assert.equal(denied.session.listChannelTags, undefined);
});

test('guide favorites stay on their original slot, independently of active view and recorder access', async t => {
  const updates: string[] = [];
  const plugin: SourcePlugin = { manifest: { id: 'guide-accounts', name: 'Guide', version: '1.0.0', slot: 'source',
    sourceCapabilities: ['liveTvDvr', 'playback'] }, async connect(values) {
    const name = String(values.name);
    let favorite = false;
    const station = () => ({ name, id: channelId, number: '7', favorite });
    return { serverId: name, serverName: name, userId, playable: true, epgGrid: async () => [],
      listChannels: async () => [station()],
      listChannelTags: async (offset, limit, search) => {
        assert.deepEqual([limit, search], [21, 'Station']);
        return Array.from({ length: Math.min(21 - offset, limit) },
          (_, i) => ({ id: String(offset + i), name: name + ' Station ' + (offset + i) }));
      },
      listFavoriteChannels: async (offset, limit, settings) => {
        assert.deepEqual([offset, limit, settings?.guideOrder], [0, 13, 'number']);
        return favorite ? [station()] : [];
      },
      async setFavorite(id, value) { favorite = value; updates.push([name, id, value].join(':')); },
      async signOut() {} };
  } };
  const hub = createLibraryHub([plugin], '1');
  t.after(() => hub.close());
  const connect = (name: string) => hub.connectSlot({ pluginId: 'guide-accounts', values: { name }, deviceId: 'A' });
  const a = await connect('a'), b = await connect('b');
  const favorites = (id: string) => hub.liveChannels(id, 0, true, { guideOrder: 'number', showGuideChannelNumber: false });
  await hub.selectSlot(b.slotId);
  const tags = await hub.liveChannelTags(a.slotId, 0, '  Station  ');
  assert.equal(tags.next, 20);
  assert.equal(tags.entries.length, 20);
  assert.equal(tags.entries[0]!.name, 'a Station 0');
  assert.deepEqual(await hub.liveChannelTags(b.slotId, tags.next, 'Station'), {
    entries: [{ id: '20', name: 'b Station 20' }], next: null,
  });
  assert.ok(!(await favorites(a.slotId)).entries.length);
  await hub.setChannelFavorite(a.slotId, channelId, true);
  const page = await favorites(a.slotId);
  assert.equal(page.favoriteActionAvailable, true);
  assert.equal(page.tagsAvailable, true);
  assert.equal(page.entries[0]?.number, undefined);
  assert.equal(page.entries[0]?.favorite, true);
  assert.deepEqual((await favorites(b.slotId)).entries, []);
  assert.equal((await hub.liveChannels(a.slotId)).entries[0]?.number, '7');
  await hub.release();
  // Releasing the player keeps the account. Removing the slot revokes access.
  assert.equal((await favorites(a.slotId)).entries[0]?.favorite, true);
  await hub.removeSlot(a.slotId);
  await assert.rejects(hub.setChannelFavorite(a.slotId, channelId, false));
  await assert.rejects(hub.liveChannelTags(a.slotId, 0, 'Station'));
  assert.deepEqual((await favorites(b.slotId)).entries, []);
  assert.deepEqual(updates, ['a:' + channelId + ':true']);
});

test('identical server playback IDs keep their own reports across account changes and late cancellation', async () => {
  const updates: string[] = [];
  const retiring = new AbortController();
  const plugin: SourcePlugin = { manifest: { id: 'test-source', name: 'Guide', version: '1.0.0', slot: 'source',
    sourceCapabilities: ['liveTvDvr', 'playback'] }, async connect(values) {
    const name = String(values.name);
    return { serverId: name, serverName: name, userId, playable: true, listChannels: async () => [], epgGrid: async () => [],
      async prepareLiveChannel() {
        // A plugin that does not consume the optional signal can return a late stream.
        if (name === 'late') retiring.abort();
        return { id: 'same', url: 'https://guide.invalid/live', hasAudio: false, audioIndices: [], subtitleIndices: [],
          audioTracks: [], externalSubtitles: [], isHls: true, playMethod: 'Transcode', qualities: [], selectedQualityId: 'auto' };
      },
      async update(id, event) { updates.push([name, id, event].join(':')); }, async signOut() {} };
  } };
  const hub = createLibraryHub([plugin], '1');
  const connect = (name: string) => hub.connectSlot({ pluginId: 'test-source', values: { name }, deviceId: 'A' });
  const a = await connect('a'), b = await connect('b'), late = await connect('late');
  const first = await hub.prepareLiveChannel(a.slotId, channelId, [], true), second = await hub.prepareLiveChannel(b.slotId, channelId, [], true);
  assert.notEqual(first.id, second.id);
  await hub.selectSlot(b.slotId);
  await hub.update(first.id, 'start', 0, false);
  await hub.update(second.id, 'start', 0, false);
  await assert.rejects(hub.prepareLiveChannel(late.slotId, channelId, [], true, retiring.signal),
    reason => reason === retiring.signal.reason);
  assert.deepEqual(updates, ['a:same:start', 'b:same:start', 'late:same:stop']);
  await hub.update(first.id, 'stop', 0, true);
  await hub.release();
  assert.deepEqual(updates, ['a:same:start', 'b:same:start', 'late:same:stop', 'a:same:stop', 'b:same:stop']);
});
