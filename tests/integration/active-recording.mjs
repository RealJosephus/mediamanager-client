import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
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

async function decodeRecordingSegment(t, stream, address) {
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(45000)]);
  const read = async url => {
    assert.equal(url.origin, address);
    const response = await fetch(url, { signal, redirect: 'error' });
    assert.equal(response.status, 200, url.pathname);
    return response;
  };
  const first = (body, base) => {
    assert.ok(body.startsWith('#EXTM3U'));
    const path = body.split(/\r?\n/).find(line => line && !line.startsWith('#'));
    assert.ok(path);
    return new URL(path, base);
  };
  assert.ok(stream.isHls);
  const master = new URL(stream.url);
  const variant = first(await (await read(master)).text(), master);
  assert.equal(variant.searchParams.get('MediaSourceId'), stream.mediaSourceId);
  const event = await (await read(variant)).text();
  assert.ok(/^#EXT-X-PLAYLIST-TYPE:EVENT/m.test(event) && !event.includes('#EXT-X-ENDLIST'));
  const segment = first(event, variant);
  const init = event.match(/^#EXT-X-MAP:URI="([^"]+)"/m)?.[1];
  const parts = [];
  if (init) parts.push(Buffer.from(await (await read(new URL(init, variant))).arrayBuffer()));
  parts.push(Buffer.from(await (await read(segment)).arrayBuffer()));
  const input = Buffer.concat(parts);
  const probe = execFileSync('ffprobe', ['-v', 'error', '-count_frames',
    '-show_entries', 'stream=codec_name,nb_read_frames', '-of', 'json', 'pipe:0'], { input, timeout: 15000 });
  const { streams } = JSON.parse(probe.toString());
  for (const codec of ['h264', 'aac']) assert.ok(streams.some(row => row.codec_name === codec && Number(row.nb_read_frames) > 0), codec);
  t.diagnostic('Growing recording decoded via ' + (init ? 'fragmented MP4' : 'MPEG-TS') + ' HLS (' + input.length + ' bytes)');
}

export async function activeRecording(t, { address, username, password, media, file, read, save }) {
  // Give the live encoder regular keyframes while keeping the tuner socket
  // open. No EOF or final duration is available to produce this playlist.
  const bytes = execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', file, '-t', '18',
    '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'libx264', '-threads', '1', '-g', '4', '-sc_threshold', '0',
    '-c:a', 'copy', '-f', 'mpegts', 'pipe:1']);
  assert.ok(bytes.length > 20000 && bytes.length % 188 === 0 && bytes[0] === 0x47);
  const writers = new Set();
  let channels, opened = 0;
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
    response.write(bytes);
  });
  tuner.listen(0, '127.0.0.1');
  await once(tuner, 'listening');
  t.after(() => new Promise(resolve => {
    tuner.close(resolve);
    tuner.closeAllConnections();
  }));
  const jellyfin = await connectJellyfin({ address, username, password, deviceId: randomUUID(), version: '1' });
  t.after(() => jellyfin.signOut());
  const deletes = [];
  const origin = 'http://127.0.0.1:' + tuner.address().port;
  return {
    url: origin + '/original.ts',
    publish(text) { channels = text; return origin + '/channels.m3u'; },
    async fetch(input, init) {
      if (init?.method === 'DELETE' && new URL(input).pathname.startsWith('/LiveTv/')) {
        deletes.push([new URL(input).pathname, new Headers(init.headers).get('if-match')]);
      }
      return fetch(input, init);
    },
    async verify(program, recorder, emby) {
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
        const stream = await recorder.prepare(id, 0, ['application/vnd.apple.mpegurl'], true, { growingRecording: growing.growingRecording });
        try {
          assert.ok(stream.isLive && stream.mediaSourceId && stream.mediaSourceId !== id);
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
          await decodeRecordingSegment(t, browser, address);
          await recorder.update(browser.id, 'start', 0, false);
          await recorder.update(browser.id, 'progress', 2, false);
        } finally { await recorder.update(browser.id, 'stop', 2, true); }
        assert.equal(writers.size, 1);
        await assert.rejects(recorder.cancelRecordingTimer(timerId, false, { ...reviewed, recordingId: programId }), /timer-changed/);
        assert.deepEqual(deletes, []);
        await recorder.cancelRecordingTimer(timerId, false, reviewed);
        scheduled = false;
        assert.equal(deletes.length, 1);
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
        const saved = await recorder.openDownload(id, edition.downloadId ?? edition.id, { signal: t.signal });
        assert.equal(saved.status, 200);
        assert.deepEqual(Buffer.from(await saved.arrayBuffer()), bytes);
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
