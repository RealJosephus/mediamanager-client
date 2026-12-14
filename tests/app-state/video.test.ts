import assert from 'node:assert/strict';
import test from 'node:test';
import { displayTrack, firstSeasonId, finishTime, followingEpisode, hasWatchHistory, mediaBadges, playbackSourceChoices, resolveEpisodeSource, resolveVideoStep, videoPlan, type VideoClient } from '../../packages/app-state/src/video.ts';
import { applyLocaleEnvironment, diagnosticValue, i18n } from '../../packages/i18n/src/index.ts';
import type { LibraryMovie } from '../../packages/app-state/src/library.ts';

test('technical details localize ISO languages while keeping track names and transport identifiers intact', async t => {
  const original = i18n.language;
  t.after(async () => { await i18n.changeLanguage(original); });
  await applyLocaleEnvironment({ uiLocale: 'de-DE' });
  assert.equal(displayTrack({ kind: 'audio', index: 2, language: 'fre', codec: 'aac', channels: 6 }), 'Französisch · AAC · 6 Kanäle');
  assert.equal(displayTrack({ kind: 'subtitle', index: 4, title: 'Editorial {cut}', language: 'ja' }), 'Editorial {cut} · Japanisch');
  assert.equal(diagnosticValue('decoder', 'no'), 'Softwaredekodierung');
  assert.equal(diagnosticValue('color', 'limited'), 'Begrenzt');
  assert.equal(diagnosticValue('color', 'bt.2020'), 'bt.2020');
  assert.equal(diagnosticValue('delivery', 'client-proxy'), 'Externer Proxy · client-proxy');
});

const feature: LibraryMovie = { id: 'film', slotId: 'owner', versionId: 'edition', type: 'movie', title: 'Feature',
  overview: '', position: 0, duration: 300, chapters: [], versions: [{ id: 'edition', name: 'Festival', position: 0, duration: 300,
    chapters: [], partCount: 3, width: 3840, height: 2160, dynamicRange: 'HDR10' }] };
const part = (id: string) => ({ id, kind: 'video' as const, playable: true, title: id, overview: '', position: 0, duration: 30 });
test('cinema planning requests only continuation metadata and resolves each step on its own turn', async () => {
  const calls: string[] = [];
  const client: VideoClient = {
    videoExtras: async (slot, id, kind) => {
      calls.push([slot, id, kind].join('/'));
      return { entries: kind === 'intros' ? [part('bumper')] : [part('second'), part('third')], next: null };
    },
    details: async (id, _, slotId) => { calls.push(id); return { ...feature, slotId, id }; },
  };
  const plan = await videoPlan(client, feature, 0, true);
  assert.deepEqual(calls, ['owner/edition/parts', 'owner/film/intros']);
  assert.deepEqual(plan.map(step => step.id), ['bumper', 'film', 'second', 'third']);
  assert.equal((await resolveVideoStep(client, feature, plan[0]!)).id, 'bumper');
  assert.equal((await resolveVideoStep(client, feature, plan[1]!)).versionId, 'edition');
  assert.deepEqual(calls.slice(2), ['bumper']);
  const resume = await videoPlan(client, feature, 38, true);
  assert.deepEqual(resume.map(step => step.position), [38, 0, 0]);
  assert.deepEqual(calls.slice(3), ['owner/edition/parts']);
  assert.deepEqual(mediaBadges(feature.versions[0]), ['4K', 'HDR10']);
});

test('missing parts require a decision and a fallback plays exactly the selected edition', async () => {
  const client: VideoClient = { videoExtras: async () => ({ entries: [part('only')], next: null }), details: async () => feature };
  await assert.rejects(videoPlan(client, feature, 30, true), /parts/);
  assert.deepEqual(await videoPlan(client, feature, 30, true, true), [{ role: 'main', id: 'film', version: 'edition', position: 30 }]);
  assert.equal(finishTime(0, 0, 'en-US', 0), undefined);
  assert.equal(finishTime(50, 50, 'en-US', 0), undefined);
  const show = { id: 'show', title: 'A', overview: '', seasons: [{ id: 'specials', name: 'Extras', number: 0 }, { id: 'first', name: 'One', number: 1 }] };
  assert.equal(firstSeasonId(show), 'first');
  assert.equal(firstSeasonId({ ...show, display: 'episodes' }), undefined);
});

test('playback source choices distinguish accounts, separate records and the parent of an episode', () => {
  const first = { slotId: 'owner', pluginId: 'test', serverName: 'Home', username: 'Ava', title: 'Original', itemId: 'series', playable: true };
  const alternate = { ...first, itemId: 'other', title: 'Broadcast' };
  const second = { ...first, slotId: 'guest', username: 'Bob' };
  const menu = playbackSourceChoices([first, alternate, second], { ...feature, type: 'episode', seriesId: alternate.itemId });
  assert.deepEqual(menu.choices.map(option => option.label), ['Home · Ava · Original', 'Home · Ava · Broadcast', 'Home · Bob']);
  assert.equal(menu.selected, menu.choices[1]!.value);
  assert.equal(menu.target(menu.selected!), undefined);
  assert.equal(menu.target(menu.choices[0]!.value), first);
  assert.equal(menu.target(menu.choices[2]!.value), second);
  const duplicates = playbackSourceChoices([first, { ...alternate, title: first.title }], {
    slotId: 'owner', id: 'series', title: 'Series', overview: '', seasons: [],
  }, 'en-US');
  assert.deepEqual(duplicates.choices.map(option => option.label), ['Home · Ava · Original · 1', 'Home · Ava · Original · 2']);
  assert.equal(duplicates.selected, duplicates.choices[0]!.value);
});

test('episode transitions skip unavailable files and resolve the target season before changing provider', async () => {
  const movie: LibraryMovie = { ...feature, id: 'one', type: 'episode', seriesId: 'home', seasonNumber: 1, episodeNumber: 1 };
  const entry = { ...movie, seriesName: 'Show' };
  const show = { id: 'away', title: 'Show', overview: '', seasons: [
    { id: 'first', name: 'One', number: 1 }, { id: 'second', name: 'Two', number: 2 },
  ] };
  const client = {
    seriesSeasons: async () => show,
    seasonEpisodes: async (_: string, season?: string) => season === 'second'
      ? [{ ...entry, seasonNumber: 2, id: 'next' }] : [{ ...entry, id: 'copy' }],
    details: async (id: string, _: string | undefined, slotId?: string) => ({ ...movie, id, slotId }),
  };
  const target = { itemId: show.id, slotId: 'other', pluginId: 'test', serverName: 'Two', playable: true };
  const resolved = await resolveEpisodeSource(client, movie, target);
  assert.equal(resolved.movie.id, 'copy');
  assert.equal(resolved.movie.slotId, target.slotId);
  await assert.rejects(resolveEpisodeSource(client, { ...movie, episodeNumber: 3 }, target), /response/);
  const result = await followingEpisode(client, movie, {
    detail: show, seasonId: 'first', episodes: [entry, { ...entry, id: 'unavailable', missing: true, episodeNumber: 2 }],
  });
  assert.equal(result?.next.id, 'next');
  assert.equal(result?.seasonId, 'second');
  const hubs = [{ slotId: 'owner', capabilities: ['crossSourceSyncHub'] }];
  assert.equal(hasWatchHistory({ ...movie, providerIds: { tmdb: '1' } }, hubs, []), true);
  assert.equal(hasWatchHistory({ ...movie, providerIds: { anilist: '1' } }, hubs, []), false);
  assert.equal(hasWatchHistory({ ...movie, providerIds: { imdb: 'tt221' } }, [], []), false);
});
