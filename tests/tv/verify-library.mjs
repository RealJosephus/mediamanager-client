import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { verifySignedDirectory } from './verify-signed-directory.mjs';

const [log, sqlite] = process.argv.slice(2);
const requests = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
const start = 'Sessions/Playing', progress = start + '/Progress', stop = start + '/Stopped';
const metadataPath = 'Items/' + '2'.repeat(32);
assert.ok(requests.some(r => r.method === 'GET' && r.path.endsWith('/' + metadataPath + '/LocalTrailers')));
const copies = requests.filter(r => r.path === 'Backup/Export');
assert.ok(copies.length && copies.every(r => r.method === 'GET'), 'Reviewing and cancelling a copy must never submit it');
assert.deepEqual(requests.filter(r => r.path === 'System/Migrations').map(r => [r.method, r.action, r.direction]), [
  ['POST', 'status', 'from-jellyfin'], ['POST', 'status', 'from-jellyfin'],
], 'Both visits must read status. Going back must never submit a review or start the migration.');
const taskId = '7'.repeat(32);
const task = 'ScheduledTasks/' + taskId;
const commands = requests.filter(r => r.path.startsWith('ScheduledTasks/') && r.method !== 'GET');
assert.deepEqual(commands.map(r => [r.path, r.method, r.match]), [
  ['ScheduledTasks/Running/' + taskId, 'POST', '"' + '1'.repeat(64) + '"'],
  ['ScheduledTasks/Running/' + taskId, 'DELETE', '"' + '2'.repeat(64) + '"'],
]);
for (const [index, command] of commands.entries()) {
  const previous = index ? requests.indexOf(commands[index - 1]) : -1;
  const before = requests.slice(previous + 1, requests.indexOf(command));
  assert.ok(before.filter(r => r.path === task && r.execution === index + 1).length >= 2,
    'Read the selected execution on display and recheck it before committing');
}
assert.ok(requests.slice(requests.indexOf(commands[1]) + 1).some(r => r.path === task && r.execution === 3),
  'The task must be reloaded after cancellation');
const network = requests.filter(r => r.path === 'System/Configuration/network');
const selections = network.filter(r => r.method === 'POST');
assert.deepEqual(selections.map(r => [r.revision, r.port]), [[1, 8096], [2, 8097]]);
assert.ok(network.some(r => r.revision === 3 && r.selected && requests.indexOf(r) > requests.indexOf(selections[1])));
const paths = requests.filter(r => r.path.startsWith('Environment/'));
assert.deepEqual(paths.map(r => r.path.slice('Environment/'.length)), [
  'Drives', 'DirectoryContents', 'Drives', 'DirectoryContents', 'ValidatePath', 'Drives', 'DirectoryContents', 'ValidatePath',
]);
assert.deepEqual(paths.filter(r => r.path === 'Environment/ValidatePath').map(r => r.revision), [1, 2]);
assert.ok(requests.indexOf(paths[5]) > requests.indexOf(selections[0]));
assert.ok(requests.indexOf(paths[7]) < requests.indexOf(selections[1]));
const edits = requests.filter(r => r.method === 'POST' && r.path === metadataPath);
assert.deepEqual(edits.map(r => [r.match, r.lockMetadata, r.originalTitle]),
  [['"unlocked"', true, undefined], ['"locked"', true, 'Seaside']]);
const reviews = requests.filter(r => r.path === metadataPath + '/MetadataEditor' && r.match);
assert.ok(reviews.filter(r => r.match === '"unlocked"' && requests.indexOf(r) < requests.indexOf(edits[0])).length >= 2,
  'Check the item and its choices on open and before submitting');
const between = requests.slice(requests.indexOf(edits[0]) + 1, requests.indexOf(edits[1]));
assert.ok(between.some(r => r.method === 'GET' && r.path.endsWith('/' + metadataPath)
  && r.lockMetadata && !r.originalTitle), 'Saving the lock must not commit the pending title');
assert.ok(reviews.filter(r => r.match === '"locked"' && between.includes(r)).length >= 2,
  'Confirm the lock and check its revision again before submitting the title');
const confirmed = reviews.find(r => r.match === '"titled"' && requests.indexOf(r) > requests.indexOf(edits[1]));
assert.ok(confirmed);
const originals = requests.filter(r => r.path === metadataPath + '/Download');
assert.equal(originals.length, 1);
assert.ok(originals[0].bytes > 0 && originals[0].position >= 310_000_000);
assert.ok(requests.indexOf(originals[0]) > requests.indexOf(confirmed));
assert.ok(!requests.slice(requests.indexOf(originals[0]) + 1).some(r =>
  r.path === metadataPath + '/PlaybackInfo' || r.path === 'Videos/' + '2'.repeat(32) + '/stream' ||
  r.item === 'Network television' && r.path.startsWith(start)), 'Offline replay must use only the saved file');
assert.ok(requests.some(r => r.method === 'GET' && r.path.endsWith('/' + metadataPath)
  && r.lockMetadata && r.originalTitle === 'Seaside' && requests.indexOf(r) > requests.indexOf(confirmed)),
  'Return to freshly loaded movie details');
const collection = requests.filter(r => r.path.startsWith('Collections/'));
const collectionPath = 'Items/' + 'ce'.repeat(16);
assert.equal(requests.filter(r => r.path === collectionPath + '/DeleteInfo').length, 3);
assert.deepEqual(requests.filter(r => r.path === collectionPath && r.method === 'DELETE').map(r => r.match), ['"coastlines"']);
assert.ok(requests.some(r => r.path.endsWith('/' + collectionPath) && r.deleted));
assert.deepEqual(collection.map(r => [r.method, r.collected, r.movieId]), [
  ['POST', true, '2'.repeat(32)], ['DELETE', false, '2'.repeat(32)],
]);
function session(item, id) {
  const reports = requests.filter(r => r.item === item && (!id || r.session === id) && r.path.startsWith(start));
  assert.deepEqual(reports.filter(r => r.path !== progress).map(r => r.path), [start, stop], item);
  assert.equal(reports[0].path, start, item);
  assert.equal(reports.at(-1).path, stop, item);
  return reports;
}

assert.equal(requests.filter(request => request.path === 'Users/AuthenticateByName').length, 1, 'The same account must survive restart');
const accessChecks = requests.filter(r => r.path === 'Users/Me');
assert.ok(accessChecks.length && accessChecks.every(r => r.method === 'GET' && !r.status),
  'Restore the current user and verify the saved account on the server');
assert.ok(requests.indexOf(accessChecks[0]) < requests.indexOf(selections[0]), 'Review access before editing server settings');
if (!sqlite) {
  const access = requests.filter(r => r.path.startsWith('Users/ForgotPassword') || r.path === 'Users/AuthenticateByName');
  assert.deepEqual(access.map(r => [r.path, r.method, r.status, r.reset]), [
    ['Users/ForgotPassword', 'POST', undefined, undefined],
    ['Users/ForgotPassword/Pin', 'POST', undefined, false],
    ['Users/ForgotPassword', 'POST', undefined, undefined],
    ['Users/ForgotPassword', 'POST', undefined, undefined],
    ['Users/ForgotPassword/Pin', 'POST', undefined, true],
    ['Users/AuthenticateByName', 'POST', undefined, undefined],
  ]);
}
const offers = requests.filter(r => r.path === 'Items/' + '2'.repeat(32) + '/PlaybackInfo');
assert.equal(offers.length, 5);
const [denied, first, preferred, separate, restored] = offers;
const decisions = [first, preferred, restored];
assert.deepEqual(preferred.methods, ['Embed', 'External']);
assert.deepEqual(separate.methods, ['External']);
assert.deepEqual([separate.subtitle, separate.burn], [-1, false]);
assert.equal(separate.direct, false);
for (const field of ['source', 'audio', 'position', 'bitrate']) assert.equal(separate[field], preferred[field]);
assert.equal(new Set(offers.map(r => r.session)).size, offers.length);
assert.ok(!requests.some(r => r !== separate && r.session === separate.session),
  'A subtitle probe without a better track pair must not start a stream, report playback or stop the chosen session');
assert.equal(denied.direct, true);
assert.equal(denied.position, 320000000);
assert.equal(decisions[0].position, denied.position);
assert.notEqual(denied.session, decisions[0].session);
const deniedRead = requests.find(r => r.path === 'Videos/' + '2'.repeat(32) + '/stream' && r.status === 403);
assert.ok(requests.indexOf(denied) < requests.indexOf(deniedRead) && requests.indexOf(deniedRead) < requests.indexOf(decisions[0]));
assert.equal(requests.some(r => r.path.startsWith(start) && r.session === denied.session), false, 'A refused open must not mark the movie as watched');
assert.deepEqual(decisions.map(r => [r.direct, r.bitrate]), [[true, 2147483647], [false, 720000], [true, 2147483647]]);
assert.equal(new Set(decisions.map(r => r.session)).size, 3);
const [movie, transcode, original] = decisions.map(r => session('Network television', r.session));
for (const [before, decision, after] of [[movie, decisions[1], transcode], [transcode, decisions[2], original]]) {
  assert.ok(requests.indexOf(before.at(-1)) < requests.indexOf(decision));
  assert.ok(requests.indexOf(decision) < requests.indexOf(after[0]));
  assert.equal(decision.audio, 2);
  assert.equal(decision.position, before.at(-1).position);
  for (const report of [before.at(-1), after[0], after.at(-1)]) {
    assert.equal(report.audio, 2);
    assert.equal(report.subtitle, -1);
    assert.equal(report.paused, true);
    assert.ok(Math.abs(report.position - decision.position) < 10_000_000, JSON.stringify(report));
  }
}
assert.deepEqual([movie, transcode, original].map(items => items[0].methodName), ['DirectPlay', 'Transcode', 'DirectPlay']);
const vod = requests.filter(r => r.path.startsWith('vod/') && r.session === decisions[1].session);
assert.equal(vod[0]?.path, 'vod/movie.m3u8');
assert.ok(vod.some(r => /^vod\/scene1[5-9]\.ts$/.test(r.path)), 'Read the requested scene of the VOD rendition');
assert.ok(vod.some(r => /^vod\/small1[5-9]\.ts$/.test(r.path)), 'Read the matching scene of the locked rendition in the same session');
const releases = requests.filter(r => r.path === 'Videos/ActiveEncodings').sort((a, b) => a.session.localeCompare(b.session));
const recorded = requests.filter(r => r.path === 'Items/' + 'a'.repeat(32) + '/PlaybackInfo');
const recordingDetail = requests.find(r => r.path === 'Users/' + '1'.repeat(32) + '/Items/' + 'a'.repeat(32) && r.edition === 'Studio-Mix-A');
assert.ok(recordingDetail && requests.indexOf(recordingDetail) < requests.indexOf(recorded[0]));
assert.deepEqual(recorded.map(r => [r.direct, r.bitrate, r.source]), [
  [true, 2147483647, 'Studio-Mix-A'], [false, 720000, 'Studio-Mix-A'], [true, 2147483647, 'Studio-Mix-A'],
]);
assert.equal(new Set(recorded.map(r => r.session)).size, 3);
assert.equal(recorded[0].position, 320000000);
assert.deepEqual(releases.map(r => [r.method, r.session]), [['DELETE', decisions[1].session], ['DELETE', recorded[1].session]]);
assert.ok(requests.indexOf(releases[0]) > requests.indexOf(vod[0]) && requests.indexOf(releases[0]) < requests.indexOf(decisions[2]));
assert.ok(requests.indexOf(releases[1]) > requests.indexOf(recorded[1]) && requests.indexOf(releases[1]) < requests.indexOf(recorded[2]));
const replay = recorded.map(r => session('Studio replay', r.session));
assert.deepEqual(replay.map(items => items[0].methodName), ['DirectPlay', 'Transcode', 'DirectPlay']);
for (const index of [1, 2]) {
  const stopped = replay[index - 1].at(-1), next = recorded[index], resumed = replay[index][0];
  assert.ok(requests.indexOf(stopped) < requests.indexOf(next) && requests.indexOf(next) < requests.indexOf(resumed));
  assert.equal(stopped.position, next.position);
  assert.equal(next.audio, 2);
  for (const report of [stopped, resumed, replay[index].at(-1)]) {
    assert.equal(report.audio, 2);
    assert.equal(report.subtitle, -1);
    assert.equal(report.paused, true);
  }
}
assert.ok(requests.some(r => r.path === 'vod/movie.m3u8' && r.session === recorded[1].session));
assert.ok(!requests.some(r => r.path.startsWith('captions/')), 'Searching subtitles must not fetch unselected files');
assert.ok(requests.some(r => r.path === 'LiveTv/Recordings' && !r.active && requests.indexOf(r) > requests.indexOf(recorded[2])));
const browse = requests.filter(r => /\/Items\/Resume$/.test(r.path) && r.type === 'Video');
const works = requests.filter(r => /\/Items$/.test(r.path) && (r.type === 'Movie' || r.type === 'Series'));
const detail = requests.findIndex(r => r.path.endsWith('/Items/' + '2'.repeat(32)));
assert.ok(detail >= 0 && works.every(r => requests.indexOf(r) > detail && requests.indexOf(r) < requests.indexOf(denied)),
  'Home must not scan the library before or after browsing related works');
assert.deepEqual(works.map(r => [r.filter, r.type]).sort(), [
  ['genre', 'Movie'], ['genre', 'Series'], ['studio', 'Movie'], ['studio', 'Series'],
], 'Both filters must load exactly their own movie and series results');
assert.ok(requests.indexOf(browse[0]) >= 0 && requests.indexOf(browse[0]) < requests.indexOf(movie[0]));
assert.ok(requests.indexOf(browse.at(-1)) > requests.indexOf(original.at(-1)), 'The restarted app must re-open the resume section');
assert.ok(requests.some(r => r.item === 'Network television' && r.method === 'GET' && r.range), 'libmpv must perform a ranged movie read');
assert.ok(movie[0].position >= 310_000_000 && movie.at(-1).position >= movie[0].position, JSON.stringify(movie));

const sharedList = 'Playlists/' + 'ae'.repeat(16);
const sharing = requests.filter(r => r.path === sharedList || r.path === 'emby/' + sharedList + '/Items');
const grant = sharing.findIndex(r => r.method === 'POST');
assert.equal(sharing[0].path, 'emby/' + sharedList + '/Items');
assert.ok(sharing.slice(0, grant).filter(r => r.path === sharedList).length >= 2);
assert.equal(sharing.filter(r => r.method === 'POST').length, 1, 'Cancelling the review must never send a write');
assert.ok(grant >= 3 && sharing.slice(0, grant).every(r => r.method === 'GET' && !r.sharing));
assert.ok(sharing[grant].sharing && sharing.slice(grant + 1).filter(r => r.method === 'GET' && r.sharing).length >= 2,
  'Confirm the change and load the saved list after leaving the settings screen');
const programme = requests.filter(r => r.path === 'emby/Playlists/' + 'af'.repeat(16) + '/Items');
assert.deepEqual(programme.map(r => r.offset), [0, 0, 0], 'Recheck the read-only playlist separately for remote and local playback');
// Slot commands address a PlaylistItemId and never have a startIndex.
// Only a Play request can start a new programme at a numbered occurrence.
const remote = requests.filter(r => r.path === 'Sessions/lounge/Playing' && r.index !== null);
assert.equal(remote.length, 1);
assert.equal(remote[0].ids, ['d1'.repeat(16), 'd2'.repeat(16)].join(','));
assert.equal(remote[0].index, '1');
assert.equal(remote[0].position, 0);
assert.equal(remote[0].edition, 'e2'.repeat(16));
assert.ok(requests.indexOf(programme[1]) < requests.indexOf(remote[0]) && requests.indexOf(remote[0]) < requests.indexOf(programme[2]));
const prepared = requests.filter(r => r.path.endsWith('/PlaybackInfo') && ['Hillside', 'Sunset'].includes(r.item));
const editions = [
  ['Hillside', 'e1'.repeat(16), 0], ['Sunset', 'e2'.repeat(16), 320_000_000],
];
assert.deepEqual(prepared.map(r => [r.item, r.source, r.position]), sqlite ? editions : [...editions, ...editions]);
assert.equal(new Set(prepared.map(r => r.session)).size, prepared.length);
const visits = prepared.map(play => session(play.item, play.session));
for (const [index, play] of prepared.entries()) {
  const after = requests.indexOf(index ? visits[index - 1].at(-1) : programme[2]);
  const history = requests.findIndex((r, i) => i > after && r.method === 'GET' && r.edition === play.source && r.position === play.position);
  assert.ok(history > after && history < requests.indexOf(play),
    'Read the selected edition history before negotiating ' + play.item);
  const read = requests.find(r => r.method === 'GET' && r.path.startsWith('Videos/') && r.item === play.item && r.session === play.session && r.range);
  assert.ok(requests.indexOf(play) < requests.indexOf(read) && requests.indexOf(read) < requests.indexOf(visits[index][0]),
    'Read the selected video before reporting playback');
  assert.ok(visits[index].some(r => r.path === progress && r.paused), 'Report the pause before leaving ' + play.item);
}
const [opening, closing] = visits;
assert.deepEqual([opening[0].session, closing[0].session], ['a1'.repeat(16), 'a2'.repeat(16)]);
assert.ok(requests.indexOf(programme[1]) < requests.indexOf(prepared[0]));
assert.ok(requests.indexOf(opening.at(-1)) < requests.indexOf(prepared[1]));
assert.ok(closing.some(row => row.path === progress && row.paused && row.position >= 310_000_000 && row.position < 600_000_000),
  'Report the pause on the resumed last edition before the natural end');
assert.ok(requests.indexOf(prepared[1]) < requests.indexOf(closing[0]));
assert.ok(opening.at(-1).position < 240_000_000 && closing[0].position >= 310_000_000);

assert.ok(requests.some(r => r.path === 'Artists'));
assert.ok(requests.some(r => r.path === 'MusicGenres'));
assert.ok(requests.some(r => r.type === 'Audio' && r.filter === 'music-genre'));
for (const type of ['MusicAlbum', 'Audio', 'AudioBook']) assert.ok(requests.some(r => r.type === type), type);
const audioReads = requests.filter(r => r.method === 'GET' && r.path.startsWith('Audio/') && !r.status);
assert.deepEqual([...new Set(audioReads.map(r => r.item))], ['Prelude', 'Coda', 'Tidal Reading'], 'Read both discs followed by the audiobook');
// Android also receives a remote queue containing the same song and book.
// Check every decoder lifetime independently, including repeated occurrences.
const music = requests.filter(r => r.path.endsWith('/PlaybackInfo') && ['Prelude', 'Coda', 'Tidal Reading'].includes(r.item));
assert.deepEqual(music.map(r => [r.item, r.cue]), [
  ['Prelude', 0], ['Coda', 0], ['Tidal Reading', 170_000_000],
  ...(sqlite ? [] : [['Coda', 150_000_000], ['Coda', 0], ['Coda', 0], ['Tidal Reading', 0]]),
]);
assert.equal(new Set(music.map(r => r.session)).size, music.length);
const [prelude, coda, spoken, receivedSong, priorSong, repeatedSong, receivedBook] = music.map(open => {
  const reports = session(open.item, open.session);
  const firstRead = audioReads.find(r => r.item === open.item && r.session === open.session);
  assert.ok(requests.indexOf(open) < requests.indexOf(firstRead) && requests.indexOf(firstRead) < requests.indexOf(reports[0]),
    'Read the negotiated audio stream before reporting playback');
  return reports;
});
assert.equal(prelude.at(-1).position, 30_000_000, 'The first track must reach its native end');
assert.ok(requests.indexOf(prelude.at(-1)) < requests.indexOf(coda[0]), 'Close the completed track before starting the next one');
assert.ok(coda.some(r => r.path === progress && r.paused && r.position > 0), 'Report the remote pause on the second track');
const lyric = coda.find(r => r.path === progress && r.paused && r.position === 250_000_000);
assert.ok(lyric, 'Report the paused lyric seek at its exact timeline position');
const reopenedMusic = audioReads.filter(r => requests.indexOf(r) > requests.indexOf(lyric)
  && requests.indexOf(r) < requests.indexOf(coda.at(-1)));
assert.ok(reopenedMusic.some(r => r.range === 'bytes=0-'), 'Reopen the audio decoder after returning from the TV launcher');
assert.ok(reopenedMusic.every(r => r.item === 'Coda' && r.session === coda[0].session),
  'Resume the current gapless occurrence without reopening its predecessor');
assert.ok(!coda.some(r => r.paused && r.position === 300_000_000), 'A cancelled song preview does not move the playback clock');
assert.equal(coda.at(-1).position, 250_000_000, 'Closing the library preserves the selected lyric');
assert.equal(coda.at(-1).paused, true);

assert.ok(requests.some(r => r.item === 'Tidal Reading' && r.path === 'MediaSegments/' + 'b'.repeat(32)));
assert.ok(spoken.some(r => r.path === progress && r.paused && r.position === 540_000_000), 'Skip the introduction while paused');
assert.ok(!spoken.some(r => r.paused && r.position === 740_000_000), 'Crossing a chapter boundary in a preview does not report a seek');
assert.deepEqual([...new Set(spoken.filter(r => r.path === progress && r.paused && r.position >= 540_000_000).map(r => r.position))],
  [540_000_000, 640_000_000, 700_000_000], 'Report the intro skip, committed timeline seek and chapter jump in order');
assert.ok(spoken.some(r => r.path === progress && r.paused && r.position === 700_000_000), 'Seek to the chosen book chapter');
assert.equal(spoken.at(-1).position, 700_000_000);
assert.equal(spoken.at(-1).paused, true);

const live = session('Studio TV');
assert.ok(requests.some(r => r.path === 'emby/LiveTv/ChannelTags' && !r.status));
assert.ok(requests.some(r => r.path === 'emby/LiveTv/Channels' && r.tags === 'coast'));
assert.equal(live.at(-1).paused, true, 'Release the paused live channel');
const open = requests.findIndex(r => r.path === 'LiveStreams/Open' && r.method === 'POST');
const playlist = requests.findIndex(r => r.path === 'live/live.m3u8' && r.method === 'GET' && !r.status);
const segment = requests.findIndex(r => /^live\/part\d+\.ts$/.test(r.path) && r.method === 'GET' && !r.status);
assert.ok(open >= 0 && playlist > open && segment > playlist && requests.indexOf(live.at(-1)) > segment, 'Open, read and release the tuner');
const probes = requests.filter(r => r.path === 'LiveStreams/MediaInfo');
assert.equal(requests.filter(r => r.path === 'LiveStreams/Open').length, 1, 'Keep the original live tuner');
assert.deepEqual(probes.map(r => [r.method, r.live]), [['POST', 'studio-tuner']], 'Reopening statistics reuses the input probe');
assert.ok(requests.indexOf(probes[0]) > segment && requests.indexOf(probes[0]) < requests.indexOf(live.at(-1)),
  'Inspect the same tuner while the channel is playing');
assert.ok(!requests.some(r => r.path === 'LiveStreams/Close'), 'The stopped report releases the live lease');

const timerWrites = requests.filter(r => r.path.startsWith('LiveTv/Timers') && r.method !== 'GET');
assert.deepEqual(timerWrites.map(r => [r.method, r.path]), [['POST', 'LiveTv/Timers'], ['DELETE', 'LiveTv/Timers/studio-recording']]);
const defaults = requests.findIndex(r => r.path === 'LiveTv/Timers/Defaults' && r.method === 'GET');
assert.ok(defaults >= 0 && defaults < requests.indexOf(timerWrites[0]), 'Read recording defaults before scheduling');
assert.equal(requests.slice(0, requests.indexOf(timerWrites[0])).filter(r => r.path === 'LiveTv/Timers/Defaults').length, 2,
  'Load recording options and revalidate the programme immediately before scheduling');
const timerLists = requests.filter(r => r.path === 'LiveTv/Timers' && r.method === 'GET');
assert.ok(timerLists.some(r => r.count === 1 && requests.indexOf(r) > requests.indexOf(timerWrites[0])
  && requests.indexOf(r) < requests.indexOf(timerWrites[1])), 'Read the newly scheduled program from the recorder');
assert.ok(timerLists.some(r => r.count === 0 && requests.indexOf(r) > requests.indexOf(timerWrites[1])), 'Refresh timers after confirmed cancellation');
const seriesWrites = requests.filter(r => r.path === 'LiveTv/SeriesTimers/studio-series');
assert.deepEqual(seriesWrites.map(r => r.method), ['GET', 'POST'], 'Re-read the rule before merging the remote-control edits');
assert.ok(requests.slice(requests.indexOf(seriesWrites[1]) + 1).some(r => r.path === 'LiveTv/SeriesTimers' && r.anyChannel),
  'Refresh the edited series rule from the recorder');
const failures = requests.filter(r => r.status && /^(Audio\/|Sessions\/Playing|LiveTv\/|LiveStreams\/)/.test(r.path));
assert.deepEqual(failures, [], 'The server rejected a playback or DVR request');

const capabilities = requests.filter(r => r.path === 'Sessions/Capabilities/Full' || r.path === 'emby/Sessions/Capabilities/Full');
assert.ok(capabilities.every(r => !r.status));
const receiving = capabilities.filter(r => r.enabled);
const idle = ['DisplayMessage', 'DisplayContent', 'SetRepeatMode', 'SetShuffleQueue', 'SetCurrentPlaylistItem', 'MovePlaylistItem', 'RemoveFromPlaylist'];
assert.deepEqual(capabilities[0].commands, idle);
assert.ok(receiving.length && receiving.every(row => idle.every(name => row.commands.includes(name))));
assert.deepEqual(capabilities.at(-1).playable, []);
assert.deepEqual(capabilities.at(-1).commands, []);
assert.equal(capabilities.at(-1).enabled, false);

const display = ['ToggleStats', 'ToggleOsd'];
const actions = requests.filter(r => r.path === 'test-receiver' && r.action);
const controlsAt = row => requests.slice(0, requests.indexOf(row)).findLast(r => r.enabled && r.commands)?.commands;
const switching = actions.findIndex(row => row.action === 'audio');
assert.ok(switching > 2);
const toggles = actions.slice(0, switching - 2).filter(row => ['stats', 'osd'].includes(row.action));
assert.ok(['stats', 'osd'].every(action => toggles.some(row => row.action === action)));
assert.ok(toggles.every(row => display.every(name => controlsAt(row).includes(name))));
const dialog = actions.slice(switching - 2, switching + 1);
assert.deepEqual(dialog.map(row => row.action), ['stats', 'osd', 'audio']);
assert.ok(dialog.every(row => controlsAt(row).includes('SetAudioStreamIndex')
  && display.every(name => !controlsAt(row).includes(name))), 'The track dialog owns display input only');
assert.ok(display.every(name => controlsAt(actions[switching + 1]).includes(name)), 'Closing the track dialog restores display input');

if (!sqlite) {
  const order = receivedSong[0].queue;
  assert.deepEqual(order.map(row => row.Id), ['7'.repeat(32), '7'.repeat(32), 'b'.repeat(32)]);
  assert.equal(new Set(order.map(row => row.PlaylistItemId)).size, 3);
  for (const [reports, index] of [[receivedSong, 1], [priorSong, 0], [repeatedSong, 1], [receivedBook, 2]]) {
    for (const row of reports) {
      assert.deepEqual(row.queue, order);
      assert.equal(row.occurrence, order[index].PlaylistItemId);
    }
  }
  assert.ok(receivedSong.at(-1).paused && Math.abs(receivedSong.at(-1).position - 120_000_000) < 10_000_000);
  const forward = receivedSong.findIndex(row => row.paused && Math.abs(row.position - 420_000_000) < 10_000_000);
  assert.ok(forward > 0 && receivedSong.slice(forward + 1).some(row =>
    row.path === progress && row.paused && Math.abs(row.position - 120_000_000) < 10_000_000),
    'Seek forward and back in the same paused receiver occurrence');
  const muteChanges = receivedSong.filter(row => row.paused && row.volume === 52).map(row => row.muted);
  assert.deepEqual(muteChanges.filter((value, i) => value !== muteChanges[i - 1]), [false, true, false, true],
    'Report remote and local mute changes on the same paused receiver occurrence');
  for (const [before, after] of [[receivedSong, priorSong], [priorSong, repeatedSong], [repeatedSong, receivedBook]]) {
    assert.ok(requests.indexOf(before.at(-1)) < requests.indexOf(after[0]), 'Close the previous receiver session before the next start');
    assert.equal(after[0].muted, true);
    assert.equal(after[0].volume, 52);
  }
  assert.equal(receivedBook.at(-1).muted, false);
  const cast = requests.filter(row => row.cast);
  const previews = requests.filter(row => row.preview);
  const remoteActions = requests.filter(row => row.remoteAction);
  assert.deepEqual(remoteActions.map(row => [row.remoteAction, row.playing, row.accepted]), [
    ['MoveUp', false, true], ['SendString', false, false],
    ['Select', true, true], ['ToggleFullscreen', true, true], ['SendString', true, true],
  ]);
  assert.ok(remoteActions.every(row => row.path === 'Sessions/lounge/Command' && row.method === 'POST'));
  assert.ok(!requests.some(row => row.path === 'Sessions/lounge/Command' && row.status));
  assert.deepEqual(previews.map(row => row.preview), ['Network television']);
  assert.ok(requests.indexOf(previews[0]) < requests.indexOf(cast[0]));
  assert.deepEqual(cast.map(row => row.cast), ['PlayNow', 'PlayNext', 'Playing/Pause', 'SetRepeatMode',
    'SetCurrentPlaylistItem', 'MovePlaylistItem', 'RemoveFromPlaylist', 'Playing/Stop',
    'PlayNow', 'Playing/Stop']);
  assert.equal(cast[0].position, 320000000);
  assert.equal(cast[3].repeat, 'RepeatAll');
  assert.deepEqual(cast.slice(4, 7).map(row => [row.slot, row.selected, row.slots]), [
    ['encore', 'encore', ['opening-0', 'encore']],
    ['encore', 'encore', ['encore', 'opening-0']],
    ['opening-0', 'encore', ['encore']],
  ]);
  for (const command of [...cast, ...previews, ...remoteActions]) {
    const previous = requests.slice(0, requests.indexOf(command)).findLast(row =>
      row.directory || row.cast || row.preview || row.remoteAction);
    assert.equal(previous?.directory, true);
  }
  const id = 'b4'.repeat(16);
  const opens = requests.filter(r => r.path === 'Items/' + id + '/PlaybackInfo');
  assert.deepEqual(opens.slice(0, 2).map(row => [row.source, row.position, row.audio, row.subtitle, row.bitrate]), [
    [id, 320000000, 1, -1, 2147483647], [id, 320000000, 1, -1, 2147483647],
  ]);
  assert.equal(opens.length, 4);
  assert.equal(new Set(opens.map(row => row.session)).size, opens.length);
  const refused = requests.find(r => r.path === 'Videos/' + id + '/stream' && r.method === 'GET' && r.status === 503);
  assert.ok(requests.indexOf(opens[0]) < requests.indexOf(refused) && requests.indexOf(refused) < requests.indexOf(opens[1]));
  const reports = session('Receiver movie', opens[1].session);
  assert.ok(reports.every(r => r.occurrence === r.queue[r.order === 'Shuffle' ? 0 : 1].PlaylistItemId));
  assert.ok(reports.some(r => r.order === 'Shuffle' && r.repeat === 'RepeatAll'));
  assert.equal(reports[0].queue.length, 2);
  const queue = reports.at(-1).queue;
  assert.equal(queue.length, 4);
  assert.equal(new Set(queue.map(row => row.PlaylistItemId)).size, 4);
  assert.ok(queue.every(row => row.Id === id));
  assert.deepEqual(queue.slice(0, 2), reports[0].queue);
  let ended = reports.at(-1);
  for (const [offset, index] of [[2, 2], [3, 1]]) {
    const open = opens[offset];
    assert.ok(requests.indexOf(ended) < requests.indexOf(open), 'Finish the previous stream before opening another occurrence');
    assert.equal(open.position, 0);
    const following = session('Receiver movie', open.session);
    for (const row of following) {
      assert.deepEqual(row.queue, queue);
      assert.equal(row.occurrence, queue[index].PlaylistItemId);
    }
    ended = following.at(-1);
  }
  assert.deepEqual([reports[0].audio, reports[0].subtitle], [1, -1]);
  const last = reports.at(-1);
  assert.deepEqual([last.audio, last.subtitle, last.volume, last.muted, last.paused], [2, -1, 36, false, true]);
  assert.ok(Math.abs(last.position - 120000000) < 10000000);
  const caption = requests.find(r => r.path === 'receiver/captions/5.srt' && r.method === 'GET');
  assert.ok(requests.indexOf(requests.find(r => r.action === 'external')) < requests.indexOf(caption));
  const [changed, lost, restored] = requests.filter(r => r.path === 'test-realtime');
  assert.deepEqual([changed.action, lost.action, restored.action], ['change', 'lose', 'inspect']);
  assert.equal(changed.connection, lost.connection);
  assert.notEqual(restored.connection, lost.connection);
  assert.ok(receiving.every(r => r.connections.length === 1 && r.connections[0] === restored.connection),
    'Opening the receiver must reuse the connection that refreshed the catalog');
  const listen = requests.findIndex(row => row.path === 'test-receiver' && row.action === 'listen');
  assert.ok(listen > 0 && requests.slice(listen).every(row => display.every(name => !row.commands?.includes(name))),
    'Audio playback must never advertise display input');
  assert.deepEqual(actions.slice(actions.findIndex(row => row.action === 'listen')).filter(row => ['stats', 'osd'].includes(row.action))
    .map(row => row.action), ['stats', 'osd']);
}

if (sqlite) {
  const opens = requests.filter(r => r.path === 'Items/' + 'b4'.repeat(16) + '/PlaybackInfo');
  assert.equal(opens.length, 2, 'The receiver recovers the first unavailable stream before taking input');
  const reports = session('Receiver movie', opens[1].session);
  assert.deepEqual([reports[0].audio, reports.at(-1).audio, reports.at(-1).paused], [1, 2, true]);
  assert.ok(reports.every(row => row.occurrence === reports[0].occurrence));
  assert.deepEqual(actions.slice(switching + 1).map(row => row.action), ['stats', 'stop']);
  assert.deepEqual(receiving.at(-1).commands, idle);
  for (const suffix of ['/match', '/comment/8']) {
    assert.ok(requests.some(r => r.path === 'api/v1/tv-local/api/v2' + suffix && !r.status), suffix);
  }
  for (const suffix of ['/match', '/search/episodes', '/comment/7']) {
    assert.ok(requests.some(r => r.path === 'api/v1/tv-comments/api/v2' + suffix && !r.status), suffix);
  }
  const database = new DatabaseSync(sqlite, { readOnly: true });
  assert.equal(database.prepare('SELECT count(*) AS files FROM offline_download').get().files, 0);
  try {
    const saved = database.prepare('SELECT slot_id, position_seconds, synced FROM watch_progress WHERE item_id = ? AND media_source_id = ?')
      .get('2'.repeat(32), '2'.repeat(32));
    // The local seek supersedes the earlier server resume point. No other
    // account is connected and this playback did not use a server session.
    assert.ok(saved?.slot_id && saved.position_seconds >= 10 && saved.position_seconds < 30 && saved.synced === 0, JSON.stringify(saved));
    const cache = database.prepare("SELECT instance_slot_id FROM plugin_storage WHERE storage_key LIKE 'response-comment-%'").all();
    assert.deepEqual(cache.map(r => r.instance_slot_id).sort(), [saved.slot_id, 'local'].sort());
    const preference = database.prepare('SELECT enabled FROM source_plugin_preference WHERE plugin_id = ?');
    assert.equal(preference.get('danmaku-dandanplay')?.enabled, 1, 'Explicit comment playback enables the selected package');
    assert.equal(preference.get('shader-pack'), undefined, 'On demand removes the persisted decision after relaunch');
  } finally { database.close(); }
} else {
  assert.equal(requests.filter(r => r.path === 'comments.xml' && !r.status).length, 1, 'Explicit XML is fetched only on demand');
  const directory = requests.filter(r => r.path.startsWith('directory/'));
  assert.equal(directory.filter(r => r.path === 'directory/api/auth/login/hash').length, 1);
  assert.ok(directory.every(r => !r.status && (!r.code || r.code === 200)));
  verifySignedDirectory(directory);
  const reads = directory.filter(r => !r.signedMovie && r.method === 'GET' && r.from === 0);
  assert.deepEqual([...new Set(reads.map(r => r.index))].sort(), [0, 1, 2]);
  assert.equal(reads[0].index, 0, 'Open the main file before requesting any companions');
  const firstSubtitle = reads.findIndex(entry => entry.index === 2);
  const restored = reads.findIndex((r, i) => r.index === 0 && i > firstSubtitle);
  assert.ok(restored > 0 && [1, 2].every(index => reads.slice(restored + 1).some(r => r.index === index)),
    'After the launcher closes, read the current file and reattach both selected companions');
  const companion = reads.findIndex((r, i) => i > restored && r.index === 1);
  const embedded = reads.findIndex((r, i) => i > companion && r.index === 0);
  assert.ok(companion > restored && embedded > companion);
  assert.ok(reads.slice(embedded + 1).some(r => r.index === 2));
  assert.ok(!reads.slice(embedded + 1).some(r => r.index === 1), 'Do not reattach a deselected audio file');
  assert.ok(directory.slice(directory.lastIndexOf(reads.at(-1)) + 1).some(r => r.path === 'directory/api/fs/list'));
  assert.ok(requests.slice(requests.indexOf(directory[0])).every(r => !r.path.startsWith(start)),
    'A directory playback must never write to the other media server');
  const home = requests.filter(r => r.path.startsWith('home/emby/'));
  assert.equal(home.filter(r => r.login).length, 1, 'Restore the second account after a cold launch');
  const saves = home.filter(r => r.saved);
  assert.deepEqual(saves.map(r => r.saved.Id), ['custom', 'watch']);
  assert.deepEqual(saves[0].saved.Query, { IsPlayed: false, CollectionTypes: ['movies'], TagIds: ['92'] });
  assert.equal(saves[0].saved.DisplayMode, 'tv');
  assert.equal(saves[1].saved.ParentId, '52');
  assert.ok(home.some(r => r.group === 'tags' && r.search === 'alp'));
  assert.ok(home.some(r => r.group === 'playlists' && r.start === 1));
  const reopened = home.slice(home.indexOf(saves[1]) + 1);
  assert.ok(reopened.some(r => r.display === 'tv'));
  for (const [section, group, id] of [['custom', 'tags', '92'], ['watch', 'playlists', '52']]) {
    assert.ok(reopened.some(r => r.section === section && r.updated), section);
    assert.ok(reopened.some(r => r.group === group && r.ids === id), group);
  }
}
console.log('Verified paused rendition switches, ordered album playback, audiobook resume and chapter seeks, live segment reads and tuner release, and DVR creation and cancellation.');
