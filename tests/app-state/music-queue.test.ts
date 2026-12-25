import assert from 'node:assert/strict';
import test from 'node:test';
import type { SourceListMember, SourceMediaList } from '../../packages/plugin-sdk/src/index.ts';
import { mergeMembers, playlistMix, playlistSequence } from '../../packages/app-state/src/playlists.ts';
import { lyricText, lyricTimeline } from '../../packages/app-state/src/music-lyrics.ts';
import { createMusicQueue, musicQueueTrack, readMusicQueue, type SavedMusicQueue } from '../../packages/app-state/src/music-queue.ts';
import { spokenAlbumPlayback } from '../../packages/app-state/src/music.ts';

const track = { id: 'same-song', title: 'Reprise', position: 0, duration: 120 };
const collection = [1, 2, 3].map(key => ({ key, slotId: key === 2 ? 'guest' : 'listener', track }));

function playlistMusicSequence(list: SourceMediaList, member: SourceListMember, read: (offset: number) => Promise<SourceMediaList>,
  current: () => boolean) {
  return playlistSequence(list, member, read, current, 'audio');
}
function member(index: number, versionId = 'studio', extra: Partial<SourceListMember['card']> = {}): SourceListMember {
  return { index, entryId: 'entry-' + index, canMove: false, canRemove: false, firstCopyOnly: false, removal: 'single',
    card: { ...track, kind: 'track', overview: '', playable: true, versionId, ...extra } };
}
const opening = member(0), encore = member(5, 'live');
const list: SourceMediaList = { id: 'list', title: 'Reprises', kind: 'playlist', membershipRevision: 'one',
  entries: [opening, member(2, 'film', { kind: 'movie' }), member(3, 'gone', { missing: true }),
    member(4, 'blocked', { playable: false }), encore], next: 6, total: 9, editable: true };
const tail: SourceMediaList = { ...list, editable: false, next: null,
  entries: [member(7, 'spoken', { kind: 'audiobook', id: 'story' }), member(8, 'acoustic')] };

test('a playlist mix rechecks the visible read-only selection and retains the returned tracks verbatim', async () => {
  const first = { ...list, canMix: true, editable: false };
  const order = [track, { ...track, artist: 'Quartet', replayGainDb: -3 }];
  const mix = async (id: string) => { assert.equal(id, list.id); return order; };
  const reads: number[] = [];
  const read = async (offset: number) => { reads.push(offset); return offset ? tail : first; };
  assert.equal(await playlistMix(first, read, mix, () => true), order);
  assert.deepEqual(reads.splice(0), [0]);
  const full = mergeMembers(first, tail, 6);
  assert.equal(await playlistMix(full, read, mix, () => true), order);
  assert.deepEqual(reads.splice(0), [0, 6]);
  for (const change of [{ membershipRevision: 'new' }, { canMix: false }, { total: 8 },
    { entries: [member(0, 'remix'), ...first.entries.slice(1)] }]) {
    await assert.rejects(playlistMix(first, async () => ({ ...first, ...change }), mix, () => true), /configuration-changed/);
  }
  await assert.rejects(playlistMix({ ...first, kind: 'collection' }, read, mix, () => true), /unsupported/);
  await assert.rejects(playlistMix(first, async () => { throw new Error('forbidden'); }, mix, () => true), /forbidden/);
  let active = true;
  assert.deepEqual(await playlistMix(first, read, async () => [], () => active), []);
  assert.equal(await playlistMix(first, read, async () => { active = false; return order; }, () => active), undefined);
  assert.deepEqual(reads, []);
});

test('a playlist uses visible positions across gaps, keeping a separate edition on each repeated track', async () => {
  const reads: number[] = [];
  const result = await playlistMusicSequence(list, encore, async offset => {
    reads.push(offset);
    return offset ? tail : { ...list, editable: false };
  }, () => true);
  assert.deepEqual(reads, [0, 6]);
  assert.equal(result?.start, 1);
  assert.deepEqual(result?.cards.map(card => card.id), ['same-song', 'same-song', 'story', 'same-song']);
  let saved: SavedMusicQueue = { position: 0, entries: [] };
  const storage = { async loadMusicQueue() { return readMusicQueue(saved, () => true); },
    async saveMusicQueue(value: SavedMusicQueue) { saved = structuredClone(value); } };
  const queue = createMusicQueue(storage);
  await queue.restore();
  queue.enqueue('listener', result!.cards, result!.start);
  assert.equal(queue.snapshot().mediaSourceId, 'live');
  queue.suspend();
  const restored = createMusicQueue(storage);
  await restored.restore();
  const { current, entries } = restored.snapshot();
  assert.deepEqual(entries.map(row => row.mediaSourceId), ['studio', 'live', 'spoken', 'acoustic']);
  assert.equal(current, entries[1]?.key);
  restored.step(current!, -1);
  assert.equal(restored.snapshot().mediaSourceId, 'studio');
  restored.select(entries[3]!.key);
  assert.equal(restored.snapshot().mediaSourceId, 'acoustic');
});

test('a revoked, changed, interrupted or malformed playlist cannot produce a partial playback order', async () => {
  const changed = { ...tail, membershipRevision: 'two' };
  assert.throws(() => mergeMembers(list, changed, 6), /configuration-changed/);
  for (const patch of [changed, { id: 'other' }, { total: 8 }]) {
    await assert.rejects(playlistMusicSequence(list, encore, async n => n ? { ...tail, ...patch } : list, () => true), /configuration-changed/);
  }
  for (const entries of [list.entries.slice(0, -1), [opening, member(1), ...list.entries.slice(1)],
    [opening, ...list.entries.slice(1, -1), member(5, 'different')],
    [...list.entries.slice(0, -1), { ...encore, entryId: 'another-copy' }]]) {
    await assert.rejects(playlistMusicSequence(list, encore, async n => n ? tail : { ...list, entries }, () => true), /configuration-changed/);
  }
  for (const patch of [{ next: 6 }, { entries: [member(7), member(7)] }, { entries: [member(5)] }]) {
    await assert.rejects(playlistMusicSequence(list, encore, async n => n ? { ...tail, ...patch } : list, () => true), /response/);
  }
  await assert.rejects(playlistMusicSequence(list, encore, async n => {
    if (n) throw new Error('forbidden');
    return list;
  }, () => true), /forbidden/);
  let current = true;
  assert.equal(await playlistMusicSequence(list, encore, async offset => {
    assert.equal(offset, 0);
    current = false;
    return list;
  }, () => current), undefined);
  const partial = { ...list, total: undefined };
  const short = await playlistMusicSequence(partial, encore, async offset =>
    offset ? { ...partial, next: null, entries: [] } : partial, () => true);
  assert.deepEqual(short, { start: 1, cards: [opening.card, encore.card] });
});

test('a spoken album resumes at the authorized part and starts over without rewriting source progress', async () => {
  const chapters = [{ title: 'Descent', start: 360 }];
  const book = musicQueueTrack({ ...track, kind: 'audiobook', overview: '', playable: true, duration: 720, chapters, position: 370 });
  const parts = [1, 2, 3].map(index => ({ ...book, id: String(index), continueHere: index === 2 }));
  const plan = spokenAlbumPlayback(parts)!;
  assert.deepEqual(plan.resume().map(part => part.id), ['2', '3']);
  assert.equal(spokenAlbumPlayback(parts.slice(0, 1)), undefined);
  assert.equal(spokenAlbumPlayback([parts[1]!, parts[1]!]), undefined);
  assert.equal(spokenAlbumPlayback([parts[1]!, track]), undefined);
  const queue = createMusicQueue({ async loadMusicQueue() { return { entries: [], position: 0 }; }, async saveMusicQueue() {} });
  await queue.restore();
  queue.enqueue('reader', plan.resume(), 0);
  assert.equal(queue.resumePosition(), 360);
  assert.deepEqual(queue.snapshot().entries[0]?.track.chapters, chapters);
  assert.equal(queue.snapshot().entries[0]?.track.continueHere, undefined);
  queue.enqueue('reader', plan.restart(), 0);
  assert.equal(queue.resumePosition(), 0);
  assert.deepEqual(queue.snapshot().entries.map(item => item.track.position), [0, 0, 0]);
  assert.equal(parts[1]?.position, 370);
  queue.dispose();
});

test('spoken resumes rewind once and exact chapter selections survive suspension', async () => {
  const chapters = [{ title: 'Arrival', start: 0 }, { title: 'Return', start: 360 }];
  const book = { ...track, isAudiobook: true, duration: 720, position: 370, chapters, replayGainDb: 5, peak: 0.9 };
  let saved: SavedMusicQueue = { position: 0, entries: [] };
  const storage = { async loadMusicQueue() { return readMusicQueue(saved, () => true); },
    async saveMusicQueue(value: SavedMusicQueue) { saved = structuredClone(value); } };
  const queue = createMusicQueue(storage);
  await queue.restore();
  queue.enqueue('reader', [book, track], 0);
  assert.equal(queue.resumePosition(), 360);
  queue.observe(1, 420, true, false);
  queue.suspend();
  const next = createMusicQueue(storage);
  await next.restore();
  assert.deepEqual(next.snapshot().entries[0]?.track.chapters, chapters);
  assert.equal(next.snapshot().entries[0]?.track.peak, 0.9);
  next.select(1);
  assert.equal(next.resumePosition(), 410);
  next.suspend();
  next.seekWhileSuspended(360);
  assert.equal(saved.entries[0]?.exactCue, true);
  assert.equal(saved.entries[0]?.track.position, 360);
  assert.ok(!('exactCue' in saved));
  const restored = createMusicQueue(storage);
  await restored.restore();
  restored.select(1);
  assert.equal(restored.resumePosition(), 360);
  restored.observe(1, 485, true, true);
  restored.step(1, 1);
  assert.equal(restored.resumePosition(), 0);
  restored.step(2, -1);
  assert.equal(restored.resumePosition(), 475);
  restored.ended(1);
  restored.step(2, -1);
  assert.equal(restored.resumePosition(), 0, 'Completed books restart at the beginning');
  restored.enqueue('reader', [track, book], 0);
  restored.remove(3);
  assert.equal(restored.resumePosition(), 360);
  restored.suspend();
  restored.enqueue('reader', [book]);
  restored.remove(4);
  restored.select(5);
  assert.equal(restored.resumePosition(), 360);
});

test('closing a decoder before playback does not consume an audiobook rewind or pending chapter', async () => {
  const book = { ...track, isAudiobook: true, duration: 720, position: 370 };
  let saved: SavedMusicQueue = { position: 0, entries: [] };
  const storage = { async loadMusicQueue() { return readMusicQueue(saved, () => true); },
    async saveMusicQueue(value: SavedMusicQueue) { saved = readMusicQueue(value, () => true); } };
  const queue = createMusicQueue(storage);
  await queue.restore();
  queue.enqueue('reader', [book, book], 0);
  queue.bindEdition(1, 'edition');
  assert.equal(queue.resumePosition(), 360);
  assert.equal(saved.position, 370);
  queue.observe(1, 360, true, true);
  queue.suspend();
  queue.select(1);
  assert.equal(queue.resumePosition(), 360);
  queue.step(1, 1);
  queue.step(2, -1);
  assert.equal(queue.resumePosition(), 360);
  queue.suspend();
  queue.seekWhileSuspended(230);
  queue.select(1);
  queue.observe(1, 230, true, true);
  queue.step(1, 1);
  const reopened = createMusicQueue(storage);
  await reopened.restore();
  reopened.select(2);
  assert.equal(reopened.resumePosition(), 360);
  reopened.step(2, -1);
  assert.equal(reopened.resumePosition(), 230);
  reopened.observe(1, 241, false, false);
  reopened.suspend();
  reopened.select(1);
  assert.equal(reopened.resumePosition(), 231);
});

test('the sleep timer follows track changes, cancels cleanly and stops at the last observed position', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const queue = createMusicQueue({ async loadMusicQueue() { return { entries: [], position: 0 }; }, async saveMusicQueue() {} });
  await queue.restore();
  queue.enqueue('listener', [track, track], 0);
  queue.setSleep(15);
  t.mock.timers.tick(60_000);
  queue.ended(1);
  assert.equal(queue.snapshot().current, 2);
  assert.equal(queue.snapshot().sleep?.until, 901000);
  queue.setSleep(0);
  t.mock.timers.tick(900_000);
  assert.ok(queue.snapshot().attached);
  queue.setSleep(30);
  t.mock.timers.tick(1_799_999);
  queue.observe(2, 88, false, false);
  assert.ok(queue.snapshot().attached);
  t.mock.timers.tick(1);
  assert.equal(queue.snapshot().attached, false);
  assert.equal(queue.snapshot().position, 88);
  assert.equal(queue.snapshot().sleep, undefined);
  queue.select(1);
  queue.setSleep('track');
  queue.ended(1);
  assert.equal(queue.snapshot().current, undefined);
  assert.equal(queue.snapshot().entries.length, 2);
});

test('restore validates occurrences and stores only display metadata for accessible accounts', () => {
  const saved = { current: 3, position: 140, mediaSourceId: 'https://example.com/?token=secret', entries: [null, ...collection.map(entry => ({ ...entry, token: 'secret',
    track: { ...entry.track, url: 'https://example.com/?token=secret', posterUrl: 'signed-url' } })), ...collection] };
  const allowed = readMusicQueue(saved, id => id === 'listener');
  assert.deepEqual(allowed.entries.map(({ key, track }) => [key, track.title]), [[1, 'Reprise'], [3, 'Reprise']]);
  assert.doesNotMatch(JSON.stringify(allowed), /secret|signed-url/);
  assert.equal(allowed.current, 3);
  assert.equal(allowed.position, 120);
  const removed = readMusicQueue(saved, id => id === 'guest');
  assert.equal(removed.current, undefined);
  assert.equal(removed.position, 0);
  assert.deepEqual(readMusicQueue('invalid', () => true), { entries: [], position: 0 });
});

test('queue edits and account removal preserve a live decoder; suspend and restore use its last sampled position', async () => {
  let saved: SavedMusicQueue = { current: 1, position: 7.25, entries: collection };
  const writes: SavedMusicQueue[] = [];
  const storage = { async loadMusicQueue() { return saved; },
    async saveMusicQueue(value: SavedMusicQueue) { saved = structuredClone(value); writes.push(saved); } };
  const queue = createMusicQueue(storage);
  await Promise.all([queue.restore(), queue.restore()]);
  assert.equal(queue.snapshot().attached, false);
  assert.equal(writes.length, 0);
  queue.select(1);
  queue.bindEdition(1, 'studio-edition');
  queue.observe(1, 8, false, false);
  queue.observe(1, 8.125, true, false);
  assert.equal(saved.position, 8.125);
  queue.observe(1, 8.25, true, false);
  assert.equal(saved.position, 8.25, 'A short paused native seek must checkpoint without a DOM seek event');
  const current = queue.snapshot().entries[0];
  queue.retain(new Set(['listener']));
  queue.enqueue('listener', [track, track]);
  queue.remove(3);
  queue.ended(2);
  assert.deepEqual(queue.snapshot().entries.map(e => e.key), [1, 4, 5]);
  assert.equal(queue.snapshot().entries[0], current);
  assert.equal(queue.snapshot().attached, true);
  assert.equal(queue.snapshot().position, 7.25, 'Other queue edits must preserve the initial seek for this decoder');
  assert.equal(saved.position, 8.25);
  queue.suspend();
  queue.observe(1, 0, true, true);
  queue.ended(1);
  const reopened = createMusicQueue(storage);
  await reopened.restore();
  assert.equal(reopened.snapshot().attached, false);
  assert.equal(reopened.snapshot().current, 1);
  assert.equal(reopened.snapshot().mediaSourceId, 'studio-edition');
  assert.equal(reopened.snapshot().position, 8.25);
  reopened.seekWhileSuspended(5);
  reopened.select(1);
  assert.equal(reopened.snapshot().position, 5);
  reopened.remove(1);
  assert.equal(reopened.snapshot().current, 4);
  assert.equal(reopened.snapshot().mediaSourceId, undefined);
  assert.equal(reopened.snapshot().position, 0);
  reopened.ended(4);
  assert.equal(reopened.snapshot().current, 5);
  reopened.ended(5);
  assert.equal(saved.current, undefined);
  assert.equal(reopened.snapshot().attached, false);
});

test('duplicate occurrences keep independent editions through suspension, edits and a cold launch', async () => {
  let saved: SavedMusicQueue = { entries: collection.map(row => row.key === 1 ? { ...row, mediaSourceId: 'original' } : row),
    position: 0, current: 1 };
  const storage = { async loadMusicQueue() { return readMusicQueue(saved, () => true); },
    async saveMusicQueue(value: SavedMusicQueue) { saved = structuredClone(value); } };
  const queue = createMusicQueue(storage);
  await queue.restore();
  queue.select(1);
  assert.equal(queue.snapshot().mediaSourceId, 'original');
  queue.select(3);
  assert.equal(queue.snapshot().mediaSourceId, undefined);
  const current = queue.snapshot().entries[2];
  queue.bindEdition(3, 'remaster');
  assert.equal(queue.snapshot().entries[2], current);
  assert.equal(saved.entries[2]?.mediaSourceId, 'remaster');
  assert.ok(!('mediaSourceId' in saved));
  const conflicting = readMusicQueue({ ...saved, mediaSourceId: 'studio' }, () => true);
  assert.equal(conflicting.entries[2]?.mediaSourceId, 'remaster');
  assert.ok(!('mediaSourceId' in conflicting));
  queue.select(2);
  queue.bindEdition(2, 'guest-mix');
  queue.step(2, -1);
  assert.equal(queue.snapshot().mediaSourceId, 'original');
  queue.move(3, 1);
  queue.suspend();
  const reopened = createMusicQueue(storage);
  await reopened.restore();
  assert.deepEqual(reopened.snapshot().entries.map(row => row.mediaSourceId), ['original', 'remaster', 'guest-mix']);
  reopened.select(1);
  reopened.ended(1);
  assert.equal(reopened.snapshot().mediaSourceId, 'remaster');
  reopened.retain(new Set(['listener']));
  assert.deepEqual(saved.entries.map(row => row.mediaSourceId), ['original', 'remaster']);
  reopened.bindEdition(3, 'https://account.invalid/file?secret');
  reopened.bindEdition(3, 'data:secret');
  assert.doesNotMatch(JSON.stringify(saved), /secret/);
  const corrupt = { ...saved, entries: saved.entries.map(row => ({ ...row, mediaSourceId: 'blob:secret' })) };
  assert.doesNotMatch(JSON.stringify(readMusicQueue(corrupt, () => true)), /secret/);
});

test('moving an occurrence preserves the decoder and bookmark and changes the next track, even for duplicates', async () => {
  let saved: SavedMusicQueue = { entries: collection, position: 0 };
  const storage = { async loadMusicQueue() { return saved; },
    async saveMusicQueue(value: SavedMusicQueue) { saved = structuredClone(value); } };
  const queue = createMusicQueue(storage);
  await queue.restore();
  queue.select(2);
  queue.bindEdition(2, 'live');
  queue.observe(2, 8.25, false, false);
  queue.move(2, 0);
  const moved = queue.snapshot();
  assert.equal(moved.entries[0], collection[1]);
  assert.equal(moved.attached, true);
  assert.equal(moved.current, 2);
  assert.equal(saved.position, 8.25);
  queue.move(2, 0);
  queue.move(2, -1);
  queue.move(2, 3);
  queue.move(99, 1);
  assert.equal(queue.snapshot(), moved);
  const restored = createMusicQueue(storage);
  await restored.restore();
  assert.deepEqual(restored.snapshot().entries.map(e => e.key), [2, 1, 3]);
  assert.equal(restored.snapshot().mediaSourceId, 'live');
  assert.equal(restored.resumePosition(), 8.25);
  queue.ended(2);
  assert.equal(queue.snapshot().current, 1);
  queue.remove(1);
  assert.equal(queue.snapshot().current, 3);
  assert.equal(queue.snapshot().attached, true);
});

test('removing a paused song cues its successor without starting playback or rewinding a book twice', async () => {
  const book = { ...track, isAudiobook: true, position: 42 };
  const queue = createMusicQueue({ async loadMusicQueue() { return { entries: [], position: 0 }; }, async saveMusicQueue() {} });
  await queue.restore();
  queue.enqueue('listener', [track, book, track], 0);
  queue.observe(1, 10, true, false);
  queue.remove(1);
  assert.equal(queue.snapshot().current, 2);
  assert.equal(queue.snapshot().attached, false);
  assert.equal(queue.resumePosition(), 42);
  queue.select(2);
  assert.equal(queue.resumePosition(), 32);
  queue.remove(2);
  assert.equal(queue.snapshot().attached, true);
});

test('a paused seek to the end cues the next occurrence without starting it', async () => {
  const queue = createMusicQueue({ async loadMusicQueue() { return { entries: [], position: 0 }; }, async saveMusicQueue() {} });
  await queue.restore();
  queue.enqueue('listener', [track, track, track], 0);
  queue.observe(1, 90, true, false);
  queue.ended(1);
  assert.equal(queue.snapshot().current, 2);
  assert.equal(queue.snapshot().attached, false);
  queue.select(2);
  queue.observe(2, 119, false, false);
  queue.ended(2);
  assert.equal(queue.snapshot().current, 3);
  assert.equal(queue.snapshot().attached, true);
});

test('timecoded lines follow the actual clock in either direction and plain text never acquires a seek target', () => {
  const at = lyricTimeline([{ text: 'Intro' }, { text: 'Second', start: 4.5 }, { text: 'First', start: 0, end: 3 }]);
  assert.deepEqual([-1, 0, 3, 4.5, 5, 1].map(at), [-1, 2, -1, 1, 1, 2]);
  assert.equal(lyricTimeline([{ text: 'Plain' }, { text: '' }])(1000), -1);
  const line = { text: '🎵 chorus', start: 1, cues: [{ from: 0, to: 2, start: 1, end: 2 }, { from: 3, to: 9, start: 2.5 }] };
  assert.equal(lyricText(line, 1).find(p => p.current)?.text, '🎵');
  assert.deepEqual(lyricText(line, 2), [{ text: line.text, current: false }]);
  assert.equal(lyricText(line, 3).find(p => p.current)?.text, 'chorus');
});

test('a transient restore failure leaves the existing queue intact and can be retried', async () => {
  let attempts = 0;
  const queue = createMusicQueue({
    async loadMusicQueue() {
      if (!attempts++) throw new Error('busy');
      return { entries: collection, current: 2, position: 12 };
    },
    async saveMusicQueue() { assert.fail('Overwrote the saved queue before its successful restore'); },
  });
  await queue.restore();
  assert.equal(queue.snapshot().storageError, true);
  queue.enqueue('guest', [track], 0);
  const retry = queue.restore();
  assert.equal(queue.restore(), retry);
  assert.equal(queue.snapshot().retryingStorage, true);
  await retry;
  assert.equal(attempts, 2);
  assert.equal(queue.snapshot().retryingStorage, false);
  assert.equal(queue.snapshot().storageError, false);
  assert.equal(queue.snapshot().ready, true);
  assert.equal(queue.snapshot().current, 2);
  assert.equal(queue.snapshot().position, 12);
});

test('only the latest save can clear a pending queue retry', async () => {
  const writes: PromiseWithResolvers<void>[] = [];
  const queue = createMusicQueue({
    async loadMusicQueue() { return { entries: [], position: 0 }; },
    saveMusicQueue() {
      const request = Promise.withResolvers<void>();
      writes.push(request);
      return request.promise;
    },
  });
  await queue.restore();
  queue.enqueue('listener', [track]);
  writes[0]!.reject(new Error('storage'));
  await Promise.resolve();
  assert.equal(queue.snapshot().storageError, true);
  queue.flush();
  queue.flush();
  assert.equal(writes.length, 2);
  assert.equal(queue.snapshot().retryingStorage, true);
  queue.enqueue('listener', [track]);
  writes[1]!.resolve();
  await Promise.resolve();
  assert.equal(queue.snapshot().retryingStorage, true);
  assert.equal(queue.snapshot().storageError, true);
  writes[2]!.resolve();
  await Promise.resolve();
  assert.equal(queue.snapshot().retryingStorage, false);
  assert.equal(queue.snapshot().storageError, false);
  assert.equal(queue.snapshot().entries.length, 2);
});
