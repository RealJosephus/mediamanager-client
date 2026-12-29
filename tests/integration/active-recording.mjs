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

export async function activeRecording(t, { address, username, password, media, file, read, save }) {
  const bytes = execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', file, '-t', '18',
    '-map', '0:v:0', '-map', '0:a:0', '-c', 'copy', '-f', 'mpegts', 'pipe:1']);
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
        assert.equal(entry.channelName, 'Local channel');
        assert.ok(writers.size > 0);
        deletes.length = 0;
        let reviewed;
        for (const guide of [jellyfin.liveTv, emby, recorder]) {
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
        await assert.rejects(recorder.cancelRecordingTimer(timerId, false, { ...reviewed, recordingId: programId }), /timer-changed/);
        assert.deepEqual(deletes, []);
        await recorder.cancelRecordingTimer(timerId, false, reviewed);
        scheduled = false;
        assert.equal(deletes.length, 1);
        assert.equal(deletes[0][0], '/LiveTv/Timers/' + timerId);
        assert.match(deletes[0][1], /^"[a-f0-9]{64}"$/);
        await until(() => writers.size === 0, 'The tuner input was not released', t.signal);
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
