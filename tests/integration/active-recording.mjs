import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeFrames, playlistReader } from './hls-playback.mjs';
import { connectJellyfin } from '../../packages/plugins/source-jellyfin/catalog.mjs';

async function until(read, message, signal) {
  const end = Date.now() + 60000;
  do {
    const result = await read();
    if (result) return result;
    await delay(200, undefined, { signal });
  } while (Date.now() < end);
  assert.fail(message);
}

async function decodeRecordingSegment(t, stream, address, append) {
  const { signal, read, first } = playlistReader(t, address);
  assert.ok(stream.isHls);
  const master = new URL(stream.url);
  const variant = first(await (await read(master)).text(), master);
  assert.equal(variant.searchParams.get('MediaSourceId'), stream.mediaSourceId);
  assert.equal(variant.searchParams.get('SegmentContainer'), 'mp4');
  const playlist = async () => {
    const body = await (await read(variant)).text();
    assert.ok(body.startsWith('#EXTM3U'));
    assert.match(body.match(/^#EXT-X-PLAYLIST-TYPE:\w+/m)?.[0] ?? '', /:EVENT$/);
    assert.ok(!body.includes('#EXT-X-ENDLIST'), 'Recording playback ended before tuner shutdown');
    const init = body.match(/^#EXT-X-MAP:URI="([^"]+)"/m)?.[1];
    assert.ok(init);
    return { init, segments: body.split(/\r?\n/).filter(line => line && !line.startsWith('#')),
      seconds: [...body.matchAll(/^#EXTINF:([\d.]+)/gm)].reduce((sum, match) => sum + Number(match[1]), 0) };
  };
  const original = await playlist();
  const data = async path => Buffer.from(await (await read(new URL(path, variant))).arrayBuffer());
  const init = await data(original.init);
  assert.equal(init.toString('ascii', 4, 8), 'ftyp');
  const decode = async path => {
    const media = await data(path);
    assert.ok(media.includes('moof') && media.includes('mdat'));
    decodeFrames(Buffer.concat([init, media]));
  };
  assert.ok(original.segments.length > 0 && original.seconds < 24);
  await decode(original.segments[0]);
  append();
  const extended = await until(async () => {
    const next = await playlist();
    assert.ok(next.init === original.init && original.segments.every((path, i) => path === next.segments[i]),
      'The recording changed its HLS initialization or replaced published segments');
    if (next.seconds >= 24) return next;
  }, 'The HLS playlist did not include the new tuner input', signal);
  await decode(extended.segments.at(-1));
  t.diagnostic('Decoded H.264 and AAC from a growing fMP4 playlist (' + original.seconds + ' to ' + extended.seconds + ' seconds)');
}

async function withTunedChannel(t, address, client, channelId, assertInput, inspect) {
  const { read, first, signal } = playlistReader(t, address, 120000);
  const guide = client.liveTv ?? client;
  const stream = await guide.prepareLiveChannel(channelId, ['application/vnd.apple.mpegurl'], false);
  try {
    assert.ok(stream.isLive && stream.isHls && stream.mediaSourceId);
    const master = new URL(stream.url);
    const liveId = master.searchParams.get('LiveStreamId');
    assert.ok(liveId);
    assert.equal(master.searchParams.get('PlaySessionId'), stream.id);
    assert.equal(master.searchParams.get('MediaSourceId'), stream.mediaSourceId);
    assert.equal(await guide.liveMedia(stream.id), undefined);
    await guide.beginLiveStreamRead(stream.id);
    const variant = first(await (await read(master)).text(), master);
    assertInput();
    const segments = async (before = []) => {
      const body = await (await read(variant)).text();
      assert.ok(body.startsWith('#EXTM3U') && body.includes('#EXT-X-PLAYLIST-TYPE:EVENT') && !body.includes('#EXT-X-ENDLIST'));
      const paths = body.split(/\r?\n/).filter(path => path && !path.startsWith('#'));
      assert.ok(paths.length && before.every((path, i) => path === paths[i]),
        'The running HLS event was replaced or a published segment was removed');
      assertInput();
      return paths;
    };
    const decode = async path => {
      const data = Buffer.from(await (await read(new URL(path, variant))).arrayBuffer());
      assert.ok(data.length && data[0] === 0x47 && data.length % 188 === 0);
      decodeFrames(data);
    };
    const initial = await segments();
    await decode(initial[0]);
    await client.update(stream.id, 'start', 0, false);
    await inspect({ stream, liveId, async checkGrowth() {
      const current = await segments(initial);
      const next = await until(async () => (await segments(current))[current.length],
        'The original HLS event stopped growing', signal);
      await decode(next);
      assertInput();
    } });
  } finally { await client.update(stream.id, 'stop', 2, true); }
  assert.equal(await guide.liveMedia(stream.id), undefined);
}

async function verifyTunedChannel(t, address, recorder, jellyfin, emby, channelId, requests, assertInput, admin, sessions, cancelJoin) {
  const watch = (client, inspect) => withTunedChannel(t, address, client, channelId, assertInput, inspect);
  const outputs = async count => {
    const listeners = (await sessions()).filter(row => row.NowPlayingItem?.Id === channelId);
    assert.equal(listeners.length, count);
    for (const { TranscodingInfo: info } of listeners) {
      assert.equal(info.VideoCodec, 'h264');
      assert.equal(info.AudioCodec, 'aac');
      assert.ok(!Object.hasOwn(info, 'CompletionPercentage'), 'a running live event has no final duration');
      if (Object.hasOwn(info, 'Framerate')) assert.ok(Number.isFinite(info.Framerate));
      assert.ok(Number.isFinite(info.Bitrate));
    }
    const view = await admin.loadAdminState('sessions');
    const active = view.schema.sections.flatMap(section => section.fields.filter(field => field.id.startsWith('output:')));
    assert.equal(active.length, count);
    for (const field of active) {
      assert.equal(field.kind, 'status-card');
      assert.equal(field.label, 'Server output');
      const summary = view.values[field.id];
      assert.match(summary, /Video · H264\b/);
      assert.match(summary, /Audio · AAC\b/);
      assert.doesNotMatch(summary, /LiveStreamId|PlaySessionId|api_key|https?:\/\//i);
    }
    assertInput();
  };
  let stopped;
  await watch(recorder, async ({ stream, liveId, checkGrowth }) => {
    stopped = [channelId, stream.id, stream.mediaSourceId, liveId];
    const [stats, concurrent] = await Promise.all([recorder.liveMedia(stream.id), recorder.liveMedia(stream.id)]);
    assert.deepEqual([stats?.videoCodec, stats?.width, stats?.height], ['h264', 128, 72]);
    assert.ok(stats.tracks.some(track => track.kind === 'audio' && track.codec === 'aac'));
    assert.deepEqual(concurrent, stats);
    await recorder.update(stream.id, 'progress', 2, false);
    await outputs(1);
    assert.deepEqual(await recorder.liveMedia(stream.id), stats);
    assert.deepEqual(requests.probes, [{ LiveStreamId: liveId }]);
    // The operator watches on a second device. A different account then
    // joins through Emby. All three readers must retain a single tuner.
    const playbackIds = new Set([stream.id]);
    const checkViewer = viewer => {
      assert.equal(viewer.liveId, liveId);
      assert.equal(viewer.stream.mediaSourceId, stream.mediaSourceId);
      assert.ok(!playbackIds.has(viewer.stream.id));
      playbackIds.add(viewer.stream.id);
      assertInput();
    };
    // Cancel a second device at the moment the server acknowledges its
    // allocation. The initial viewer must keep decoding on that same input.
    await cancelJoin(channelId, liveId);
    await outputs(1);
    await checkGrowth();
    await watch(jellyfin, async second => {
      checkViewer(second);
      await watch(emby, async third => {
        checkViewer(third);
        await emby.update(third.stream.id, 'progress', 2, false);
        await outputs(3);
      });
      await jellyfin.update(second.stream.id, 'progress', 2, false);
      await outputs(2);
      await second.checkGrowth();
    });
    // Track discovery and both stops must preserve the initial encoder.
    await outputs(1);
    await checkGrowth();
  });
  const idle = await admin.loadAdminState('sessions');
  assert.ok(!Object.keys(idle.values).some(key => key.startsWith('output:')));
  assert.deepEqual(requests.stops, [stopped]);
  assert.equal(requests.probes.length, 1);
}

export async function activeRecording(t, { address, username, password, media, file, read, save, admin, sessions }) {
  // Give the live encoder regular keyframes while keeping the tuner socket
  // open. No EOF or final duration is available to produce this playlist.
  const encode = ['-map', '0:v:0', '-map', '0:a:0', '-c:v', 'libx264', '-threads', '1', '-g', '4', '-sc_threshold', '0'];
  const mux = ['-c:a', 'copy', '-f', 'mpegts', 'pipe:1'];
  const bytes = execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', file, '-t', '36',
    ...encode, ...mux], { maxBuffer: 4 * 1024 * 1024 });
  assert.ok(bytes.length > 20000 && bytes.length % 188 === 0 && bytes[0] === 0x47);
  const writers = new Set();
  const split = 188 * Math.floor(bytes.length / (2 * 188));
  const broadcasts = [];
  let channels, opened = 0, onAir = false, broadcastFailure;
  const tuner = createServer((request, response) => {
    if (request.url === '/channels.m3u' && channels) {
      response.setHeader('Content-Type', 'audio/x-mpegurl');
      return response.end(channels);
    }
    if (request.url !== '/original.ts') return response.writeHead(404).end();
    response.setHeader('Content-Type', 'video/mp2t');
    if (request.method === 'HEAD') return response.end();
    opened++;
    writers.add(response);
    response.once('close', () => writers.delete(response));
    if (!onAir) {
      response.write(bytes.subarray(0, split));
      return;
    }
    // The opening probe, HLS encoder and later track inspection join a
    // live-only input at different points. Each needs fresh packets and PATs.
    const encoder = spawn('ffmpeg', ['-nostdin', '-loglevel', 'error', '-re', '-stream_loop', '-1', '-i', file,
      ...encode, '-tune', 'zerolatency', '-flush_packets', '1', ...mux], { stdio: ['ignore', 'pipe', 'inherit'] });
    let closing = false;
    response.once('close', () => {
      closing = true;
      encoder.stdout.destroy();
      encoder.kill();
    });
    encoder.once('error', error => { broadcastFailure = error; response.destroy(); });
    broadcasts.push(new Promise(resolve => encoder.once('close', (code, signal) => {
      if (!closing) {
        broadcastFailure ??= Error('Live broadcast stopped early (' + (signal ?? code) + ')');
        response.destroy();
      }
      resolve();
    })));
    encoder.stdout.pipe(response, { end: false });
  });
  tuner.listen(0, '127.0.0.1');
  await once(tuner, 'listening');
  t.after(async () => {
    await new Promise(resolve => {
      tuner.close(resolve);
      tuner.closeAllConnections();
    });
    await Promise.all(broadcasts);
    if (broadcastFailure) throw broadcastFailure;
  });
  let joining;
  const jellyfin = await connectJellyfin({ address, username, password, deviceId: randomUUID(), version: '1',
    async transport(input, init) {
      const response = await fetch(input, init);
      if (!joining) return response;
      const { pathname, searchParams } = new URL(input);
      if (pathname === '/LiveStreams/Open') {
        joining.owner.abort();
        const { MediaSource } = await response.clone().json();
        joining.opened.push([response.status, MediaSource.LiveStreamId, MediaSource.RequiresClosing]);
      } else if (pathname === '/LiveStreams/Close') {
        joining.closed.push([response.status, searchParams.get('LiveStreamId')]);
      } else if (pathname.startsWith('/Sessions/Playing')) joining.reports.push(pathname);
      return response;
    } });
  t.after(() => jellyfin.signOut());
  async function cancelJoin(channelId, liveId) {
    const owner = new AbortController();
    joining = { owner, opened: [], closed: [], reports: [] };
    try {
      await assert.rejects(jellyfin.liveTv.prepareLiveChannel(channelId, ['application/vnd.apple.mpegurl'], false, owner.signal),
        reason => owner.signal.aborted && reason === owner.signal.reason);
      assert.deepEqual(joining.opened, [[200, liveId, true]]);
      assert.deepEqual(joining.closed, [[204, liveId]]);
      assert.deepEqual(joining.reports, []);
      t.diagnostic('A cancelled Jellyfin device released its shared tuner handle before starting playback');
    } finally { joining = undefined; }
  }
  const deletes = [];
  const requests = { probes: [], stops: [] };
  let operatorAuthorization;
  const origin = 'http://127.0.0.1:' + tuner.address().port;
  return {
    url: origin + '/original.ts',
    publish(text) { channels = text; return origin + '/channels.m3u'; },
    async fetch(input, init) {
      const { pathname, origin } = new URL(input);
      if (origin === address && pathname === '/LiveTv/Recordings') {
        operatorAuthorization = new Headers(init.headers).get('authorization');
      }
      if (init?.method === 'DELETE' && pathname.startsWith('/LiveTv/')) {
        deletes.push([pathname, new Headers(init.headers).get('if-match')]);
      }
      if (init?.method === 'POST' && pathname === '/LiveStreams/MediaInfo') requests.probes.push(JSON.parse(init.body));
      if (init?.method === 'POST' && pathname === '/Sessions/Playing/Stopped') {
        const { ItemId, PlaySessionId, MediaSourceId, LiveStreamId } = JSON.parse(init.body);
        if (LiveStreamId) requests.stops.push([ItemId, PlaySessionId, MediaSourceId, LiveStreamId]);
      }
      return fetch(input, init);
    },
    async verify(program, recorder, embyChannels) {
      const emby = embyChannels.liveTv;
      const previous = await read();
      const { RecordingPath, MediaLocationsCreated, EnableRecordingSubfolders } = previous;
      await save({ ...previous, RecordingPath: media, MediaLocationsCreated: [], EnableRecordingSubfolders: false });
      const { id: programId, channelId, startIso, endIso } = program;
      let scheduled = false;
      try {
        await recorder.scheduleRecording({ programId, channelId, startIso, endIso, series: false, recordAnyTime: true });
        scheduled = true;
        const entry = await until(async () => (await recorder.listRecordings()).entries.find(row => row.inProgress && row.timerId),
          'The recording did not appear in the existing library', t.signal);
        const { id, timerId } = entry;
        assert.notEqual(id, timerId);
        assert.notEqual(id, programId);
        assert.equal(entry.channelName, 'Local channel');
        assert.ok(writers.size > 0);
        deletes.length = 0;
        let reviewed;
        for (const guide of [jellyfin.liveTv, emby, recorder]) {
          const airing = await guide.programDetails(programId);
          assert.equal(airing.timerId, timerId);
          const copy = await guide.recordingForProgram(airing);
          assert.deepEqual([copy?.id, copy?.timerId, copy?.inProgress, copy?.canPlay], [id, timerId, true, true]);
          await assert.rejects(guide.recordingTimer(timerId, false, programId), /timer-changed/);
          const matches = (await guide.listRecordings()).entries.filter(row => row.id === id);
          assert.deepEqual(matches.map(row => [row.inProgress, row.timerId, row.canPlay]), [[true, timerId, true]]);
          reviewed = await guide.recordingTimer(timerId, false, id);
          assert.deepEqual([reviewed.recordingId, reviewed.programId, reviewed.channelId, reviewed.status, reviewed.canEdit],
            [id, programId, channelId, 'InProgress', false]);
        }
        const growing = await recorder.details(id);
        assert.ok(growing.growingRecording && growing.versionIdIsPlaceholder);
        assert.ok(growing.versions.every(version => !version.downloadable));
        assert.ok(operatorAuthorization);
        const download = (source, method) => fetch(address + '/emby/Items/' + encodeURIComponent(id)
          + '/Download?mediaSourceId=' + encodeURIComponent(source), {
          signal: t.signal, method, headers: { Authorization: operatorAuthorization, Range: 'bytes=0-31' },
        });
        const unavailable = async source => {
          for (const method of ['GET', 'HEAD']) {
            const denied = await download(source, method);
            assert.equal(denied.status, 404);
            assert.equal(denied.headers.get('Content-Range'), null);
            assert.equal(denied.headers.get('Content-Disposition'), null);
          }
        };
        await unavailable(id);
        const stream = await recorder.prepare(id, 0, ['application/vnd.apple.mpegurl'], true, { growingRecording: growing.growingRecording });
        try {
          assert.ok(stream.isLive && stream.mediaSourceId && stream.mediaSourceId !== id);
          await unavailable(stream.mediaSourceId);
          const url = new URL(stream.url);
          assert.equal(url.origin, address);
          assert.ok(!url.pathname.includes('/LiveRecordings/'));
          assert.equal(writers.size, 1);
          await recorder.update(stream.id, 'start', 0, false);
          await recorder.update(stream.id, 'progress', 2, false);
        } finally { await recorder.update(stream.id, 'stop', 2, true); }
        assert.equal(writers.size, 1);
        const browser = await recorder.prepare(id, 0, ['application/vnd.apple.mpegurl'], false, { growingRecording: true });
        try {
          assert.ok(browser.isLive && browser.mediaSourceId === stream.mediaSourceId);
          await recorder.update(browser.id, 'start', 0, false);
          await decodeRecordingSegment(t, browser, address, () => {
            assert.equal(opened, 1);
            assert.equal(writers.size, 1);
            for (const writer of writers) writer.write(bytes.subarray(split));
          });
          await recorder.update(browser.id, 'progress', 2, false);
        } finally { await recorder.update(browser.id, 'stop', 2, true); }
        assert.equal(writers.size, 1);
        await assert.rejects(recorder.cancelRecordingTimer(timerId, false, { ...reviewed, recordingId: programId }), /timer-changed/);
        assert.deepEqual(deletes, []);
        await recorder.cancelRecordingTimer(timerId, false, reviewed);
        scheduled = false;
        assert.equal(deletes.length, 1);
        assert.equal(opened, 1);
        assert.equal(deletes[0][0], '/LiveTv/Timers/' + timerId);
        assert.match(deletes[0][1], /^"[a-f0-9]{64}"$/);
        await until(() => writers.size === 0, 'The tuner input was not released', t.signal);
        for (const guide of [jellyfin.liveTv, emby, recorder]) {
          assert.equal(await guide.recordingForProgram({ ...program, timerId }), undefined);
        }
        await assert.rejects(recorder.cancelRecordingTimer(timerId, false, reviewed), /timer-changed/);
        assert.equal(deletes.length, 1);
        const archived = (await recorder.listRecordings()).entries.filter(row => row.id === id);
        assert.deepEqual(archived.map(row => [row.inProgress, row.timerId]), [[false, undefined]]);
        const movie = await recorder.details(id);
        assert.ok(!movie.growingRecording && !movie.versionIdIsPlaceholder);
        const edition = movie.versions.find(version => version.id === movie.versionId);
        assert.equal(edition?.downloadable, true);
        await unavailable(stream.mediaSourceId);
        const partial = await download(id, 'GET');
        assert.equal(partial.status, 206);
        assert.equal(partial.headers.get('Content-Range'), 'bytes 0-31/' + bytes.length);
        assert.deepEqual(Buffer.from(await partial.arrayBuffer()), bytes.subarray(0, 32));
        const saved = await recorder.openDownload(id, edition.downloadId ?? edition.id, { signal: t.signal });
        assert.equal(saved.status, 200);
        assert.deepEqual(Buffer.from(await saved.arrayBuffer()), bytes);
        onAir = true;
        await verifyTunedChannel(t, address, recorder, jellyfin, embyChannels, channelId, requests, () => {
          assert.equal(opened, 2);
          assert.equal(writers.size, 1);
        }, admin, sessions, cancelJoin);
        await until(() => writers.size === 0, 'Stopping live playback did not release its tuner', t.signal);
        assert.equal(opened, 2, 'Track inspection opened a second tuner');
        t.diagnostic('Decoded three live HLS sessions sharing one tuner across two accounts and verified growth after each stop');
      } catch (reason) {
        t.diagnostic(JSON.stringify({ opened, activeInputs: writers.size, scheduled }));
        if (scheduled) {
          try {
            const current = (await recorder.listRecordingTimers()).find(timer => !timer.series && timer.programId === programId);
            t.diagnostic('Recording status: ' + (current?.status ?? 'absent'));
            if (current) await recorder.cancelRecordingTimer(current.id, false, current);
          } catch (cleanup) { throw new AggregateError([reason, cleanup], 'Recording and timer cleanup failed'); }
        }
        throw reason;
      } finally {
        await save({ ...await read(), RecordingPath, MediaLocationsCreated, EnableRecordingSubfolders });
      }
    },
  };
}
