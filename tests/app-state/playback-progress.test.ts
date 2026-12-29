import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmedPlaybackClock, playbackProgress } from '../../apps/web/src/playback-progress.ts';

test('only the settled decoder and media element can commit a playback position', () => {
  let pending = true;
  const player = { seeking: () => pending, video: { seeking: false } };
  assert.equal(confirmedPlaybackClock(player, { time: 23 }), false);
  player.video.seeking = true;
  pending = false;
  assert.equal(confirmedPlaybackClock(player, { time: 23 }), false);
  player.video.seeking = false;
  for (const time of [0, 23.125]) assert.equal(confirmedPlaybackClock(player, { time }), true);
  for (const time of [NaN, -1, Infinity]) assert.equal(confirmedPlaybackClock({}, { time }), false);
});

test('pause and final seek survive teardown behind a slow progress report', async () => {
  const owner = new AbortController();
  const sent: string[] = [];
  const reports = playbackProgress(owner.signal, () => sent.push('error'));
  const held = Promise.withResolvers<void>();
  reports.submit(false, async () => { sent.push('playing'); await held.promise; });
  await Promise.resolve();
  for (let i = 1; i <= 500; i++) reports.submit(true, async () => { sent.push('paused ' + i); });
  const stopping = reports.finish();
  owner.abort();
  reports.submit(false, async () => { sent.push('stale'); });
  assert.deepEqual(sent, ['playing']);
  held.resolve();
  await stopping;
  assert.deepEqual(sent, ['playing', 'paused 500']);
  assert.equal(reports.busy, false);
});

test('progress failures preserve the newest pause and resume in order', async () => {
  const sent: string[] = [];
  const reports = playbackProgress(new AbortController().signal, () => sent.push('error'));
  reports.submit(false, async () => { throw Error('network'); });
  for (let i = 1; i <= 100; i++) {
    reports.submit(true, async () => { sent.push('pause ' + i); });
    reports.submit(false, async () => { sent.push('resume ' + i); });
  }
  await reports.finish();
  assert.deepEqual(sent, ['error', 'pause 100', 'resume 100']);
});

test('replacing a decoder discards queued samples from its previous clock', async () => {
  const owner = new AbortController();
  const held = Promise.withResolvers<void>();
  const sent: string[] = [];
  const reports = playbackProgress(owner.signal, () => sent.push('error'));
  reports.submit(false, () => held.promise);
  await Promise.resolve();
  reports.submit(true, async () => { sent.push('old pause'); });
  owner.abort();
  held.reject(Error('cancelled'));
  await reports.finish();
  assert.deepEqual(sent, []);
});
