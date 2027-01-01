import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readerFixture } from './reader/fixture.mjs';
import { directoryFixture } from './directory-fixture.mjs';
import { receiverFixture } from './receiver-fixture.mjs';
import { homeFixture } from './home-fixture.mjs';

const [moviePath, output, media] = process.argv.slice(2);
assert.ok(moviePath && output && media);
const video = await readFile(moviePath);
const directory = directoryFixture(video, await readFile(join(media, 'companion.flac')), true);
const commentsXml = await readFile(new URL('./comments.xml', import.meta.url));
await mkdir(output, { recursive: true });
const log = join(output, 'requests.jsonl');
await writeFile(log, '');
const userId = '1'.repeat(32), movieId = '2'.repeat(32), playSessionId = '3'.repeat(32);
const token = 'tv-fixture-token', title = 'Network television';
let viewerPassword = 'tv-fixture-password', recoveryCode;
const viewer = {
  Id: userId, Name: 'viewer', ServerId: 'native-tv-library', Configuration: { HidePlayedInLatest: true },
  Policy: { IsAdministrator: true, EnableContentDownloading: true, EnableLiveTvAccess: true, EnableLiveTvManagement: true, EnableCollectionManagement: true },
};
const collection = { Id: 'ce'.repeat(16), Type: 'BoxSet', Name: 'Coastlines', IsFolder: true };
const programme = { Id: 'af'.repeat(16), Type: 'Playlist', Name: 'Matinee', IsFolder: true, Etag: 'programme-4' };
const managed = { Id: 'ae'.repeat(16), Type: 'Playlist', Name: 'Double bill', IsFolder: true };
const managedPath = 'Playlists/' + managed.Id, guest = { Id: 'ae'.repeat(15) + '01', Name: 'Taylor' };
let sharing = false;
const shorts = ['Hillside', 'Sunset'].map((Name, index) => {
  const Id = (index ? 'd2' : 'd1').repeat(16), MediaSourceId = (index ? 'e2' : 'e1').repeat(16);
  return { Id, Name, MediaSourceId, Type: 'Movie', RunTimeTicks: 600_000_000,
    MediaSources: [{ Id: MediaSourceId, Container: 'mkv', SupportsDirectPlay: true, RunTimeTicks: 600_000_000,
      MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'ffv1' }, { Type: 'Audio', Index: 1, Codec: 'flac' }] }],
    UserData: { Played: false, PlaybackPositionTicks: index ? 0 : 320_000_000 } };
});
let collected = false;
let collectionDeleted = false;
const books = await readerFixture(join(media, 'books'), userId, token);
const home = homeFixture();
const artist = { Id: '4'.repeat(32), Type: 'MusicArtist', Name: 'Studio Quartet' };
const musicGenre = { Id: 'a1'.repeat(16), Type: 'MusicGenre', Name: 'Chamber music' };
const album = { Id: '5'.repeat(32), Type: 'MusicAlbum', Name: 'Two rooms', AlbumArtist: artist.Name };
const tracks = [
  { Id: '6'.repeat(32), Name: 'Prelude', ParentIndexNumber: 1, RunTimeTicks: 30_000_000 },
  { Id: '7'.repeat(32), Name: 'Coda', ParentIndexNumber: 2, RunTimeTicks: 1_200_000_000 },
].map(track => ({ ...track, Type: 'Audio', IndexNumber: 1, Artists: [artist.Name], AlbumId: album.Id, Album: album.Name }));
const audio = new Map(await Promise.all(tracks.map(async track =>
  [track.Id, await readFile(join(media, track.Name.toLowerCase() + '.wav'))])));
const spoken = { Id: 'b'.repeat(32), Name: 'Tidal Reading', Type: 'AudioBook', RunTimeTicks: 1_200_000_000,
  UserData: { PlaybackPositionTicks: 270_000_000 }, NormalizationGain: 6,
  Chapters: [{ Name: 'Arrival', StartPositionTicks: 0 }, { Name: 'Return', StartPositionTicks: 700_000_000 }] };
audio.set(spoken.Id, await readFile(join(media, 'spoken.wav')));
const channel = { Id: '8'.repeat(32), Name: 'Studio TV', Number: '7' };
const recording = { Id: 'a'.repeat(32), Name: 'Studio replay', Type: 'Episode', ChannelName: channel.Name,
  RunTimeTicks: 600_000_000, UserData: { PlaybackPositionTicks: 320_000_000 } };
const recordedEdition = 'Studio-Mix-A';
const translations = Array.from({ length: 8 }, (_, offset) => ({
  Type: 'Subtitle', Index: 5 + offset, Codec: 'srt', IsExternal: true, DeliveryMethod: 'External',
  Title: 'Director ' + (5 + offset), DeliveryUrl: '/captions/' + (5 + offset) + '.srt?ApiKey=' + token,
}));
const program = { Id: '9'.repeat(32), Name: 'Studio broadcast', ChannelId: channel.Id,
  StartDate: new Date(Date.now() - 1800_000).toISOString(), EndDate: new Date(Date.now() + 3600_000).toISOString() };
const [playlistHeader, ...segments] = (await readFile(join(media, 'live.m3u8'), 'utf8')).replaceAll('\r\n', '\n').split('#EXTINF:');
assert.ok(segments.length >= 3 && !segments.at(-1).includes('#EXT-X-ENDLIST'));
const liveSession = 'studio-live', lease = 'studio-tuner';
const liveProbe = JSON.parse(await readFile(join(media, 'studio-live.json'), 'utf8'));
const liveTracks = liveProbe.streams.map(track => ({
  Type: track.codec_type === 'video' ? 'Video' : 'Audio', Index: track.index, Codec: track.codec_name,
  Width: track.width, Height: track.height, Channels: track.channels,
}));
assert.deepEqual(liveTracks.map(track => [track.Type, track.Index, track.Codec]), [['Video', 0, 'h264'], ['Audio', 1, 'aac']]);
const remoteId = 'b4'.repeat(16);
const remoteMovie = { Id: remoteId, Name: 'Receiver movie', Type: 'Movie', RunTimeTicks: 600_000_000,
  MediaSources: [{ Id: remoteId, Container: 'mkv', SupportsDirectPlay: true, RunTimeTicks: 600_000_000,
    MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'ffv1' },
      { Type: 'Audio', Index: 1, Codec: 'flac' }, { Type: 'Audio', Index: 2, Codec: 'flac' },
      { Type: 'Subtitle', Index: 3, Codec: 'ass' }, { Type: 'Subtitle', Index: 4, Codec: 'ass' },
      { ...translations[0], DeliveryUrl: '/receiver/captions/5.srt?ApiKey=' + token }] }],
  UserData: { Played: false, PlaybackPositionTicks: 0 } };
const receiver = receiverFixture(userId, token, remoteMovie, tracks[1], spoken);
let remoteRevision = 0, musicRevision = 0, playlistRevision = 0;
const sessions = new Map([
  [remoteId, { id: '', source: remoteId, name: remoteMovie.Name }],
  [movieId, { id: playSessionId, source: movieId, name: title }],
  ...shorts.map(short => [short.Id, { id: '', source: short.MediaSourceId, name: short.Name }]),
  ...[...tracks, spoken].map(track => [track.Id, { id: '', source: track.Id, name: track.Name }]),
  [channel.Id, { id: liveSession, source: 'studio-source', name: channel.Name }],
  [recording.Id, { id: '', source: recordedEdition, name: recording.Name }],
]);
let tunedAt, timer;
let seriesRule = { ...program, Name: 'Studio reruns', ProgramId: program.Id, Id: 'studio-series',
  RecordAnyChannel: false, RecordNewOnly: true, RecordAnyTime: true, SkipEpisodesInLibrary: true,
  Days: ['Monday', 'Thursday'], KeepUpTo: 4, PrePaddingSeconds: 30, PostPaddingSeconds: 90 };
let movieRevision = 0, recordingRevision = 0, encoding;
// PlaybackInfo can offer more than one subtitle profile for the same
// edition. Only fetching a master playlist starts an encoding.
const vodOffers = new Map();
let lockMetadata = false;
let originalTitle;
const metadataRevision = () => originalTitle ? '"titled"' : lockMetadata ? '"locked"' : '"unlocked"';
const certificatePath = '/keys/TV & cinema.pfx';
const network = { CertificatePath: '', CertificatePassword: 'server-private', InternalHttpPort: 8096 };
let networkRevision = 1;
const artworkTask = { Id: '7'.repeat(32), Name: 'Verify artwork', Key: 'fixture.artwork', Triggers: [] };
let execution = 1;
let position = 32 * 10_000_000;
const screen = { Id: 'lounge', DeviceName: 'Lounge screen', DeviceId: 'lounge-player', Client: 'Projector',
  ServerId: 'native-tv-library', UserId: userId, SupportsRemoteControl: true, IsActive: true, PlayableMediaTypes: ['Video'],
  SupportedCommands: ['DisplayContent', 'SetRepeatMode', 'SetShuffleQueue', 'SetVolume', 'Mute', 'Unmute',
    'SetCurrentPlaylistItem', 'MovePlaylistItem', 'RemoveFromPlaylist',
    'MoveUp', 'MoveDown', 'MoveLeft', 'MoveRight', 'Select', 'ToggleFullscreen', 'SendString'] };
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (!url.pathname.startsWith('/library/')) return res.writeHead(404).end();
  const path = url.pathname.substring('/library/'.length);
  const parts = [];
  for await (const part of req) parts.push(part);
  const body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined;
  const record = (data = {}) => appendFileSync(log, JSON.stringify({ path, method: req.method, ...data }) + '\n');
  if (path.startsWith('directory/')) return directory(req, res, path.slice('directory/'.length), body, record);
  const json = (status, data) => {
    if (status >= 400) record({ status });
    return res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  };
  const query = url.searchParams;
  if (path.startsWith('home/emby/')) return home(req, res, path.slice('home/emby/'.length), query, body, record, json);
  if (receiver.handle(req, res, path, body, record, json)) return;
  if (path === 'Users/' + userId + '/Items/' + remoteId) {
    record({ receiver: 'detail' });
    return json(200, remoteMovie);
  }
  if (path === 'Items/' + remoteId + '/PlaybackInfo' && req.method === 'POST') {
    if (!body.EnableDirectPlay || body.MediaSourceId !== remoteId) return json(400, {});
    const session = (++remoteRevision).toString().padStart(32, 'b');
    sessions.get(remoteId).id = session;
    record({ item: remoteMovie.Name, session, source: body.MediaSourceId, position: body.StartTimeTicks,
      audio: body.AudioStreamIndex, subtitle: body.SubtitleStreamIndex, bitrate: body.MaxStreamingBitrate });
    return json(200, { PlaySessionId: session, MediaSources: remoteMovie.MediaSources });
  }
  const caption = /^(?:receiver\/)?captions\/([5-9]|1[0-2])\.srt$/.exec(path)?.[1];
  if (caption) {
    if (query.get('ApiKey') !== token) return json(401, {});
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, {});
    const text = '1\n00:00:01,000 --> 00:00:03,000\nDirector ' + caption + '\n\n';
    record();
    return res.writeHead(200, { 'Content-Type': 'application/x-subrip', 'Content-Length': Buffer.byteLength(text) })
      .end(req.method === 'GET' ? text : undefined);
  }
  if (path.startsWith('api/v1/tv-local/api/v2/')) {
    if (req.headers.authorization || req.headers.cookie) return json(403, {});
    record();
    if (path.endsWith('/match') && body?.fileName === 'Television colors' && body.fileSize === video.length
      && body.matchMode === 'hashAndFileName' && body.fileHash === createHash('md5').update(video.subarray(0, 16 * 1024 * 1024)).digest('hex'))
      return json(200, { isMatched: true, matches: [{ animeTitle: title, episodeTitle: 'Local episode', episodeId: 8 }] });
    if (path.endsWith('/comment/8')) return json(200, { comments: [{ p: '0,5,255,viewer', m: 'Matched original' }] });
    return json(400, {});
  }
  if (path === 'comments.xml') {
    if (req.headers.authorization || req.headers.cookie || [...query].length) return json(403, {});
    record();
    return res.writeHead(200, { 'Content-Type': 'application/xml' }).end(commentsXml);
  }
  if (path.startsWith('api/v1/tv-comments/api/v2/')) {
    if (req.headers.authorization || req.headers.cookie) return json(403, {});
    record();
    if (path.endsWith('/match') && body?.fileName === title && body?.videoDuration === 60) return json(200, { matches: [] });
    if (path.endsWith('/search/episodes') && query.get('anime') === title) return json(200, {
      animes: [{ animeTitle: title, episodes: [{ episodeId: 7, episodeTitle: 'TV episode' }] }],
    });
    if (path.endsWith('/comment/7')) return json(200, { comments: [{ p: '32,5,65535,viewer', m: 'Network comments' }] });
    return json(400, {});
  }
  if (books({ req, res, path, query, body, record })) return;
  const list = rows => json(200, { Items: rows, TotalRecordCount: rows.length });
  if (path === 'System/Info/Public' && req.method === 'GET') return json(200, {
    ProductName: 'MediaManager', ServerName: 'Television', Id: 'native-tv-library', Version: '13.0.0', StartupWizardCompleted: true,
  });
  if (path === 'Users/ForgotPassword' && req.method === 'POST') {
    if (!['viewer', 'directory'].includes(body?.EnteredUsername) || req.headers.authorization?.includes('Token=')) return json(403, {});
    record();
    if (body.EnteredUsername === 'directory') return json(200, { Action: 'PinCode', PinFile: 'https://accounts.example.test/recover' });
    recoveryCode = '69380527';
    return json(200, { Action: 'PinCode', PinFile: '/data/recovery.json' });
  }
  if (path === 'Users/ForgotPassword/Pin' && req.method === 'POST') {
    if (!recoveryCode || req.headers.authorization?.includes('Token=')) return json(403, {});
    if (body?.Pin === '123456') {
      record({ reset: false });
      return json(200, { Success: false, UsersReset: [] });
    }
    if (body?.Pin !== recoveryCode) return json(404, {});
    viewerPassword = recoveryCode;
    recoveryCode = undefined;
    record({ reset: true });
    return json(200, { Success: true, UsersReset: ['viewer'] });
  }
  if (path === 'Users/AuthenticateByName' && req.method === 'POST') {
    if (body?.Username !== 'viewer' || body.Pw !== viewerPassword) return json(401, {});
    record();
    return json(200, { User: viewer, AccessToken: token, ServerId: viewer.ServerId });
  }
  const song = /^Audio\/([0-9a-f]{32})\/stream$/.exec(path)?.[1];
  const replay = path === `Videos/${recording.Id}/stream`;
  const clip = shorts.find(row => path === 'Videos/' + row.Id + '/stream');
  const receiving = path === 'Videos/' + remoteId + '/stream';
  if (path === `Videos/${movieId}/stream` || replay || clip || audio.has(song) || receiving) {
    if (query.get('ApiKey') !== token) return json(401, {});
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, {});
    if (!song && !replay && !clip && !receiving && movieRevision === 1) return json(403, { Message: 'Private fixture reason' });
    if (receiving && (query.get('Static') !== 'true' || query.get('MediaSourceId') !== remoteId ||
        query.get('PlaySessionId') !== sessions.get(remoteId).id)) return json(400, {});
    if (receiving && req.method === 'GET' && remoteRevision === 1) return json(503, { Message: 'Private fixture reason' });
    if (clip && (query.get('Static') !== 'true' || query.get('MediaSourceId') !== clip.MediaSourceId ||
        query.get('PlaySessionId') !== sessions.get(clip.Id).id)) return json(400, {});
    if (replay && (query.get('Static') !== 'true' || query.get('MediaSourceId') !== recordedEdition ||
        query.get('PlaySessionId') !== sessions.get(recording.Id).id)) return json(400, {});
    if (song && (query.get('Static') !== 'true' || query.get('MediaSourceId') !== song ||
        query.get('PlaySessionId') !== sessions.get(song).id)) return json(400, {});
    const bytes = audio.get(song) ?? video;
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
    if (start > end) return res.writeHead(416, { 'Content-Range': `bytes */${bytes.length}` }).end();
    if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
    record({ item: sessions.get(receiving ? remoteId : replay ? recording.Id : song ?? clip?.Id ?? movieId).name,
      session: query.get('PlaySessionId'), range: req.headers.range });
    return res.writeHead(range ? 206 : 200, { 'Content-Type': song ? 'audio/wav' : 'video/x-matroska', 'Accept-Ranges': 'bytes',
      'Content-Length': end + 1 - start, 'X-Stream-Strip-Mode': 'server' }).end(req.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
  }
  if (/^vod\/(?:(?:movie|main|low)\.m3u8|(?:scene|small)\d\d\.ts)$/.test(path)) {
    const id = query.get('PlaySessionId');
    if (query.get('ApiKey') !== token || req.method !== 'GET') return json(403, {});
    if (!encoding && path === 'vod/movie.m3u8' && vodOffers.has(id)) {
      sessions.get(vodOffers.get(id)).id = encoding = id;
      vodOffers.clear();
    }
    if (!encoding || id !== encoding) return json(403, {});
    record({ session: encoding });
    const data = await readFile(join(media, path.slice(4)));
    if (path.endsWith('.m3u8')) {
      const body = data.toString('utf8').replace(/(?:scene|small)\d\d\.ts|(?:main|low)\.m3u8/g, name => name + '?' + query);
      return res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' }).end(body);
    }
    return res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end(data);
  }
  if (path === 'live/live.m3u8' || /^live\/part\d\d\.ts$/.test(path)) {
    if (query.get('ApiKey') !== token || query.get('LiveStreamId') !== lease || tunedAt === undefined) return json(403, {});
    if (req.method !== 'GET') return json(405, {});
    record();
    if (path.endsWith('.m3u8')) {
      const available = 3 + Math.floor((Date.now() - tunedAt) / 2000);
      const body = playlistHeader + segments.slice(0, available).map(segment => '#EXTINF:' +
        segment.replace(/part\d\d\.ts/, name => name + '?ApiKey=' + token + '&LiveStreamId=' + lease)).join('');
      return res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' }).end(body);
    }
    return res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end(await readFile(join(media, path.slice(5))));
  }
  if (!req.headers.authorization?.includes(`Token="${token}"`)) return json(401, {});
  if (path === 'Items/' + movieId + '/Download') {
    if (!lockMetadata || !originalTitle || req.method !== 'GET' || req.headers.range || query.has('ApiKey')) return json(403, {});
    record({ bytes: video.length, position });
    return res.writeHead(200, { 'Content-Type': 'video/x-matroska', 'Content-Length': video.length,
      'Accept-Ranges': 'bytes', ETag: '"original"' }).end(video);
  }
  if (path === 'System/Configuration') return json(200, { ServerName: 'Television' });
  if (path === 'System/Migrations') {
    if (req.method !== 'POST' || body?.action !== 'status' || body.direction !== 'from-jellyfin' ||
        Object.keys(body).length !== 2) return json(400, {});
    record({ action: body.action, direction: body.direction });
    return json(200, { state: 'idle', workspace: '/mnt/television/migration', installations: ['jellyfin'] });
  }
  if (path === 'ScheduledTasks' || path.startsWith('ScheduledTasks/')) {
    const revision = '"' + String(execution).repeat(64) + '"';
    const state = execution === 2 ? { State: 'Running', CurrentProgressPercentage: 37 }
      : { State: 'Idle', ...execution === 3 && { LastExecutionResult: { Status: 'Cancelled' } } };
    if (path === 'ScheduledTasks' && req.method === 'GET') {
      record({ execution });
      return json(200, [{ ...artworkTask, ...state }]);
    }
    if (path === 'ScheduledTasks/' + artworkTask.Id && req.method === 'GET' && query.get('includeExecutionRevision') === 'true') {
      record({ execution });
      return json(200, { ...artworkTask, ...state, ExecutionRevision: revision });
    }
    if (path !== 'ScheduledTasks/Running/' + artworkTask.Id || execution > 2 ||
        req.method !== (execution === 1 ? 'POST' : 'DELETE')) return json(405, {});
    if (req.headers['if-match'] !== revision) return json(412, {});
    record({ execution, match: req.headers['if-match'] });
    execution++;
    return res.writeHead(204).end();
  }
  if (path === 'Backup') {
    res.setHeader('ETag', '"tv-backups"');
    res.setHeader('X-MediaManager-Backup-Storage', '1');
    return json(200, [{ Path: '/private/evening.zip', DateCreated: '2026-03-01T10:00:00Z',
      ServerVersion: '13.0.0', BackupEngineVersion: '1.0',
      Options: { Database: true, Metadata: true, Subtitles: true, Trickplay: true } }]);
  }
  if (path === 'Backup/Export') {
    record();
    if (req.method !== 'GET') return json(405, {});
    res.setHeader('ETag', '"tv-destination"');
    return json(200, { ArchiveTag: '"tv-backups"', Directory: '/private', LocalSameVolume: true,
      Configured: true, Available: true, Target: '/mnt/archive', SameVolume: true });
  }
  if (path === 'Storage/Status') return json(200, { instances: [], delivery: {
    revision: 'tv', mounts: [], streamProxy: { selected: 'disabled', profiles: [] },
  } });
  if (path === 'Environment/Drives' && req.method === 'GET') {
    record();
    // Let the modal present with only Cancel before publishing the root listing.
    await new Promise(resolve => setTimeout(resolve, 600));
    return json(200, [{ Type: 'Directory', Name: 'Key store', Path: '/keys' }]);
  }
  if (path === 'Environment/DirectoryContents' && req.method === 'GET') {
    if (query.get('path') !== '/keys' || query.get('includeFiles') !== 'true'
      || query.get('includeDirectories') !== 'true') return json(400, {});
    record({ revision: networkRevision });
    return json(200, [
      { Type: 'Directory', Name: 'Archives', Path: '/keys/other' },
      { Type: 'File', Name: 'Television certificate', Path: certificatePath },
    ]);
  }
  if (path === 'Environment/ValidatePath' && req.method === 'POST') {
    if (body?.Path !== certificatePath || body.IsFile !== true || body.ValidateWritable !== false) return json(400, {});
    record({ revision: networkRevision });
    return res.writeHead(204).end();
  }
  if (path === 'System/Configuration/network') {
    const tag = '"network-' + networkRevision + '"';
    if (req.method === 'GET') {
      res.setHeader('ETag', tag);
      record({ revision: networkRevision, selected: network.CertificatePath === certificatePath });
      return json(200, network);
    }
    if (req.method !== 'POST' || req.headers['if-match'] !== tag || body?.CertificatePath !== certificatePath
      || body.CertificatePassword !== network.CertificatePassword || body.InternalHttpPort !== network.InternalHttpPort) return json(400, {});
    record({ revision: networkRevision, port: body.InternalHttpPort });
    networkRevision++;
    if (networkRevision === 2) {
      network.InternalHttpPort = 8097;
      return res.writeHead(412).end();
    }
    Object.assign(network, body);
    return res.writeHead(204).end();
  }
  if (path === 'Videos/ActiveEncodings' && req.method === 'DELETE') {
    if (!encoding || query.get('playSessionId') !== encoding) return json(409, {});
    record({ session: encoding });
    encoding = undefined;
    return res.writeHead(204).end();
  }
  const movie = { Id: movieId, Type: 'Movie', Name: title, LockData: lockMetadata, ProductionYear: 2020, RunTimeTicks: 60 * 10_000_000,
    OriginalTitle: originalTitle, CanDownload: lockMetadata && !!originalTitle,
    LocalTrailerCount: 1, RemoteTrailers: [{ Url: 'https://example.invalid/preview', Name: 'Festival preview' }],
    GenreItems: [{ Name: 'Ocean stories', Id: 'c'.repeat(32) }], Studios: [{ Name: 'Harbor Films', Id: 'd'.repeat(32) }],
    ProviderIds: { Tmdb: '221' }, UserData: { Played: false, IsFavorite: false, PlaybackPositionTicks: position } };
  if (path === 'Sessions' && query.has('controllableByUserId')) {
    if (query.get('controllableByUserId') !== userId) return json(403, {});
    record({ directory: true });
    return json(200, [screen, { ...screen, Id: 'guest', UserId: guest.Id, DeviceName: 'Private screen' }]);
  }
  if (path === 'emby/Sessions/PlayQueue' && req.method === 'GET') {
    if (query.get('Id') !== screen.Id || !screen.NowPlayingItem) return json(404, {});
    const Items = screen.NowPlayingQueue.map(entry => ({ ...entry,
      Name: entry.Id === movie.Id ? movie.Name : shorts.find(row => row.Id === entry.Id).Name }));
    record({ slots: Items.map(row => row.PlaylistItemId) });
    return json(200, { Items, TotalRecordCount: Items.length });
  }
  if (path === 'emby/Sessions/lounge/Command' && req.method === 'POST') {
    const entries = screen.NowPlayingQueue;
    const slot = body.Arguments.PlaylistItemId ?? body.Arguments.PlaylistItemIds;
    const index = entries.findIndex(entry => entry.PlaylistItemId === slot);
    if (index < 0 || !screen.NowPlayingItem) return json(409, {});
    if (body.Name === 'SetCurrentPlaylistItem') screen.PlaylistItemId = slot;
    else if (body.Name === 'MovePlaylistItem') entries.splice(Number(body.Arguments.NewIndex), 0, ...entries.splice(index, 1));
    else if (body.Name === 'RemoveFromPlaylist' && slot !== screen.PlaylistItemId) entries.splice(index, 1);
    else return json(400, {});
    record({ cast: body.Name, slot, selected: screen.PlaylistItemId, slots: entries.map(entry => entry.PlaylistItemId) });
    return res.writeHead(204).end();
  }
  if (path.startsWith('Sessions/lounge/') && req.method === 'POST') {
    const operation = path.slice('Sessions/lounge/'.length);
    if (operation === 'Command' && ['MoveUp', 'Select', 'ToggleFullscreen', 'SendString'].includes(body?.Name)) {
      const playing = screen.NowPlayingItem?.MediaType === 'Video', text = body.Name === 'SendString';
      if (body.Name === 'ToggleFullscreen' && !playing || Object.keys(body).length !== (text ? 2 : 1) ||
          text && (body.Arguments?.String !== (playing ? 'tv moon' : 'oak') || Object.keys(body.Arguments).length !== 1))
        return json(400, {});
      // Refuse the idle text request. Verify the payload in memory and keep it out of the request log.
      const accepted = !text || playing;
      record({ remoteAction: body.Name, playing, accepted });
      return res.writeHead(accepted ? 204 : 409).end();
    }
    if (operation === 'Command' && body.Name === 'DisplayContent') {
      if (screen.NowPlayingItem || body.Arguments.ItemId !== movie.Id || body.Arguments.ItemName !== movie.Name ||
          body.Arguments.ItemType !== movie.Type) return json(400, {});
      record({ preview: body.Arguments.ItemName });
      return res.writeHead(204).end();
    }
    if (operation === 'Playing' && query.get('playCommand') === 'PlayNow') {
      const items = query.get('itemIds') === movieId ? [movie] : shorts;
      const index = Number(query.get('startIndex'));
      if (query.get('itemIds') !== items.map(item => item.Id).join(',') || !items[index]) return json(400, {});
      screen.NowPlayingItem = { ...items[index], MediaType: 'Video' };
      screen.PlayState = { PlaySessionId: 'lounge-session', IsPaused: false, CanSeek: true,
        PositionTicks: Number(query.get('startPositionTicks')), IsMuted: false, VolumeLevel: 35,
        RepeatMode: 'RepeatNone', PlaybackOrder: 'Default' };
      screen.NowPlayingQueue = items.map(({ Id }, i) => ({ Id, PlaylistItemId: 'opening-' + i }));
      screen.PlaylistItemId = screen.NowPlayingQueue[index].PlaylistItemId;
    } else if (operation === 'Playing' && query.get('itemIds') === movieId && query.get('playCommand') === 'PlayNext') {
      screen.NowPlayingQueue.splice(1, 0, { Id: movieId, PlaylistItemId: 'encore' });
    } else if (operation === 'Playing/Pause') screen.PlayState.IsPaused = true;
    else if (operation === 'Command' && body.Name === 'SetRepeatMode') screen.PlayState.RepeatMode = body.Arguments.RepeatMode;
    else if (operation === 'Playing/Stop') {
      delete screen.NowPlayingItem;
      delete screen.PlayState;
    } else return json(400, {});
    record({ cast: query.get('playCommand') || body?.Name || operation,
      ids: query.get('itemIds'), index: query.get('startIndex'), edition: query.get('mediaSourceId'),
      position: screen.PlayState?.PositionTicks, repeat: screen.PlayState?.RepeatMode });
    return res.writeHead(204).end();
  }
  if ((path === 'Users/Me' || path === 'Users/' + userId) && req.method === 'GET') {
    record();
    return json(200, viewer);
  }
  if (path === 'Items/' + movieId + '/MetadataEditor') {
    const tag = metadataRevision();
    const match = req.headers['if-match'];
    if (match && match !== tag) return json(412, {});
    record({ match, tag });
    res.setHeader('ETag', tag);
    return json(200, { ExternalIdInfos: [{ Key: 'Tmdb', Name: 'TMDB' }], Countries: [], Cultures: [], ParentalRatingOptions: [] });
  }
  if (path === 'Items/' + movieId && req.method === 'POST') {
    if (originalTitle || req.headers['if-match'] !== metadataRevision()) return json(412, {});
    if (body?.Name !== title || body?.Id !== movieId || body?.ProductionYear !== 2020 || body?.LockData !== true
      || body.OriginalTitle !== (lockMetadata ? 'Seaside' : undefined)
      || 'UserData' in body || 'ProviderIds' in body || 'Studios' in body) return json(400, {});
    originalTitle = body.OriginalTitle;
    lockMetadata = true;
    record({ lockMetadata, originalTitle, match: req.headers['if-match'] });
    return res.writeHead(204).end();
  }
  if (path === 'Users/' + userId + '/Items/' + collection.Id) {
    if (collectionDeleted) { record({ deleted: true }); return json(404, {}); }
    return json(200, { ...collection, CanDelete: true });
  }
  if (path === 'Items/' + collection.Id + '/DeleteInfo') {
    res.setHeader('ETag', '"coastlines"');
    record();
    return json(200, { Paths: [] });
  }
  if (path === 'Items/' + collection.Id && req.method === 'DELETE') {
    if (collectionDeleted || collected || req.headers['if-match'] !== '"coastlines"') return json(412, {});
    collectionDeleted = true;
    record({ match: req.headers['if-match'] });
    return res.writeHead(204).end();
  }
  if (path === 'Users/' + userId + '/Items/' + managed.Id) return json(200, managed);
  if (path === 'Users' && query.get('IsDisabled') === 'false') return json(200, [guest]);
  if (path === managedPath + '/Users/' + userId) return json(200, { UserId: userId, CanEdit: true });
  if (path === 'emby/' + managedPath + '/Items') { record({ sharing }); return list([]); }
  const permissions = [{ UserId: guest.Id, CanEdit: true }];
  if (path === managedPath + '/Users') return json(200, sharing ? permissions : []);
  if (path === managedPath) {
    if (req.method === 'GET') {
      record({ sharing });
      res.setHeader('ETag', sharing ? '"v2"' : '"v1"');
      return json(200, { Shares: sharing ? permissions : [], OpenAccess: sharing, ItemIds: [] });
    }
    if (req.method !== 'POST' || sharing || req.headers['if-match'] !== '"v1"') return json(412, {});
    if (Object.keys(body ?? {}).length !== 2 || body?.IsPublic !== true || body?.Users?.length !== 1
      || body.Users[0].UserId !== guest.Id || body.Users[0].CanEdit !== true) return json(400, {});
    sharing = true;
    record({ sharing });
    return res.writeHead(204).end();
  }
  if (path === 'Users/' + userId + '/Items/' + programme.Id) return json(200, programme);
  if (path === 'Playlists/' + programme.Id + '/Users/' + userId) return json(200, { UserId: userId, CanEdit: false });
  if (path === 'emby/Playlists/' + programme.Id + '/Items') {
    record({ offset: Number(query.get('StartIndex')) });
    return list(shorts.map((short, i) => ({ ...short, PlaylistItemId: 'p' + String(i).padStart(32, '0') })));
  }
  for (const short of shorts) {
    if (path === 'Users/' + userId + '/Items/' + short.Id) { record({ item: short.Name }); return json(200, short); }
    if (path === 'Users/' + userId + '/Items/' + short.MediaSourceId) {
      // The selected edition has its own item and history. Give the
      // primary item the opposite progress to catch cross-edition reuse.
      const position = short === shorts[0] ? 0 : 320_000_000;
      record({ edition: short.MediaSourceId, position });
      return json(200, { ...short, Id: short.MediaSourceId, UserData: { Played: false, PlaybackPositionTicks: position } });
    }
    if (path === 'Items/' + short.Id + '/PlaybackInfo') {
      if (!body?.EnableDirectPlay || body.MediaSourceId !== short.MediaSourceId) return json(400, {});
      const session = sessions.get(short.Id);
      if (session.id) return json(409, {});
      session.id = (0xa1 + playlistRevision++).toString(16).repeat(16);
      record({ item: short.Name, session: session.id, position: body.StartTimeTicks, source: body.MediaSourceId });
      return json(200, { PlaySessionId: session.id, MediaSources: short.MediaSources });
    }
  }
  if (path === 'Collections/' + collection.Id + '/Items') {
    if (query.get('Ids') !== movieId || query.has('EntryIds') || req.method !== (collected ? 'DELETE' : 'POST')) {
      record({ rejected: true, collected, correctMovie: query.get('Ids') === movieId, entryIds: query.has('EntryIds') });
      return json(400, {});
    }
    collected = !collected;
    record({ collected, movieId });
    return res.writeHead(204).end();
  }
  if (path === 'UserViews') return list([{ Id: 'f'.repeat(32), Name: 'Cinema', CollectionType: 'movies' }]);
  if (path === 'Users/' + userId + '/GroupingOptions') return json(200, [{ Id: 'f'.repeat(32), Name: 'Cinema' }]);
  if (path === 'Localization/Cultures') return json(200, [{ ThreeLetterISOLanguageName: 'eng', DisplayName: 'English' }]);
  if (path === 'DisplayPreferences/usersettings') return json(200, { CustomPrefs: Object.fromEntries(
    Array.from({ length: 10 }, (_, i) => ['homesection' + i, ['resume', 'smalllibrarytiles'][i] ?? 'none'])) });
  if (path === 'Users/' + userId + '/Items/Resume') {
    record({ type: query.get('MediaTypes') });
    return list([receiver.resume(movie)]);
  }
  if (path === 'Items/' + movieId + '/ThemeMedia') return json(200, {});
  if (path === `Users/${userId}/Items/${movieId}/LocalTrailers`) { record(); return json(200, []); }
  if (path === 'Items/' + movieId + '/Similar') return list([]);
  if (path === 'Artists' && req.method === 'GET') { record(); return list([artist]); }
  if (path === 'MusicGenres' && req.method === 'GET' && query.get('UserId') === userId && query.get('IncludeItemTypes') === 'Audio') {
    record();
    return list([musicGenre]);
  }
  if (path === `Users/${userId}/Items`) {
    const type = query.get('IncludeItemTypes');
    const filter = query.get('GenreIds') === musicGenre.Id ? 'music-genre' : query.get('GenreIds') === movie.GenreItems[0].Id ? 'genre'
      : query.get('StudioIds') === movie.Studios[0].Id ? 'studio' : undefined;
    record({ type, filter });
    if (type === 'BoxSet') return list(collectionDeleted ? [] : [collection]);
    if (type === 'Playlist') return list([programme, managed]);
    if (query.get('ParentId') === collection.Id) return list(collected ? [movie] : []);
    if (filter === 'music-genre') return list(type === 'Audio' ? [tracks[1]] : []);
    if (filter) {
      if (type === 'Movie') return list([movie]);
      return list(type === 'Series' ? [{ Id: 'e'.repeat(32), Type: 'Series',
        Name: filter === 'genre' ? 'Distant coast' : 'Harbor lights', ProductionYear: 2022 }] : []);
    }
    if (type === 'MusicAlbum') return list(query.get('ArtistIds') === artist.Id ? [album] : []);
    if (type === 'AudioBook' && query.get('Fields')?.includes('Chapters')) return list([spoken]);
    if (type === 'Audio') return list(query.get('ParentId') === album.Id ? [...tracks].reverse() : []);
    return list([movie]);
  }
  if (path === `Users/${userId}/Items/${movieId}`) { record({ lockMetadata, originalTitle }); return json(200, movie); }
  if (path === 'LiveTv/Recordings' && req.method === 'GET') {
    const active = query.get('IsInProgress') === 'true';
    record({ active });
    return list(active ? [] : [recording]);
  }
  if (path === `Users/${userId}/Items/${recording.Id}` && req.method === 'GET') {
    record({ edition: recordedEdition });
    return json(200, { ...recording, MediaSources: [{ Id: recordedEdition, ItemId: recording.Id, Container: 'mkv' }] });
  }
  const recorded = path === `Items/${recording.Id}/PlaybackInfo`;
  if (path === `Items/${movieId}/PlaybackInfo` || recorded) {
    const profiles = body?.DeviceProfile?.DirectPlayProfiles;
    if (!profiles?.some(profile => profile.Container.includes('mkv') && profile.VideoCodec.split(',').includes('ffv1'))) return json(400, {});
    const direct = body.EnableDirectPlay;
    // The guide omits the edition. The authenticated recording detail pins it.
    const edition = recorded ? recordedEdition : movieId;
    const expectedSource = !recorded && movieRevision === 0 ? undefined : edition;
    if (encoding || body.MediaSourceId !== expectedSource || body.MaxStreamingBitrate !== body.DeviceProfile.MaxStreamingBitrate ||
        (!direct && (body.MaxStreamingBitrate !== 720000 || !body.EnableTranscoding || body.AudioStreamIndex !== 2))) return json(400, {});
    const session = recorded ? (++recordingRevision).toString().padStart(32, '4') : (++movieRevision).toString().padStart(32, '3');
    const item = recorded ? recording.Id : movieId;
    if (direct) {
      sessions.get(item).id = session;
      vodOffers.clear();
    } else {
      vodOffers.set(session, item);
    }
    record({ position: body.StartTimeTicks, audio: body.AudioStreamIndex, bitrate: body.MaxStreamingBitrate, session, direct,
      source: body.MediaSourceId, subtitle: body.SubtitleStreamIndex, burn: body.AlwaysBurnInSubtitleWhenTranscoding,
      methods: [...new Set(body.DeviceProfile.SubtitleProfiles.map(profile => profile.Method))] });
    return json(200, { PlaySessionId: session, MediaSources: [{
      Id: edition, Container: 'mkv', Bitrate: 1200000, SupportsDirectPlay: direct, SupportsTranscoding: true,
      ...(!direct ? { TranscodingSubProtocol: 'hls', TranscodingUrl: '/vod/movie.m3u8?ApiKey=' + token + '&PlaySessionId=' + session,
        TranscodeReasons: ['ContainerBitrateExceedsLimit'] } : {}),
      MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' },
        { Type: 'Audio', Index: 1, Codec: 'flac' }, { Type: 'Audio', Index: 2, Codec: 'flac' },
        { Type: 'Subtitle', Index: 3, Codec: 'ass' }, { Type: 'Subtitle', Index: 4, Codec: 'ass' },
        ...(recorded ? translations : [])],
    }] });
  }
  const track = [...tracks, spoken].find(track => path === `Items/${track.Id}/PlaybackInfo`);
  const received = [...tracks, spoken].find(value => path === `Users/${userId}/Items/${value.Id}`);
  if (received && req.method === 'GET') {
    record({ item: received.Name, receiver: 'detail' });
    return json(200, received);
  }
  if (req.method === 'GET' && path === 'MediaSegments/' + spoken.Id) {
    record({ item: spoken.Name });
    return list([{ ItemId: spoken.Id, Type: 'Intro', StartTicks: 10_000_000, EndTicks: 540_000_000 }]);
  }
  if (req.method === 'GET' && path === 'Audio/' + tracks[1].Id + '/Lyrics') {
    record({ item: tracks[1].Name });
    return json(200, { Metadata: {}, Lyrics: [{ Text: 'Opening verse', Start: 0 }, { Text: 'Quiet room', Start: 250_000_000 }] });
  }
  if (track && req.method === 'POST') {
    if (!body?.DeviceProfile?.DirectPlayProfiles?.some(p => p.Type === 'Audio' && p.Container.split(',').includes('wav'))) return json(400, {});
    const session = 'music-' + ++musicRevision;
    sessions.get(track.Id).id = session;
    record({ item: track.Name, cue: body.StartTimeTicks, session });
    return json(200, { PlaySessionId: session, MediaSources: [{ Id: track.Id, Container: 'wav',
      HasSegments: track === spoken, RunTimeTicks: track.RunTimeTicks,
      SupportsDirectPlay: true, MediaStreams: [{ Type: 'Audio', Index: 0, Codec: 'pcm_s16le' }] }] });
  }
  if (path === 'emby/LiveTv/ChannelTags' && req.method === 'GET' && query.get('UserId') === userId) {
    record();
    return list([{ Id: 'coast', Name: 'Coastal stations' }]);
  }
  if (path === 'emby/LiveTv/Channels' && req.method === 'GET' && query.get('UserId') === userId) {
    const tags = query.get('TagIds');
    record({ tags });
    return list(tags === 'coast' ? [channel] : []);
  }
  if (path === 'LiveTv/Channels' && req.method === 'GET') { record(); return list([channel]); }
  if (path === 'LiveTv/GuideInfo' && req.method === 'GET') {
    record();
    return json(200, { StartDate: program.StartDate, EndDate: new Date(Date.now() + 3 * 86400000).toISOString() });
  }
  if (path === 'LiveTv/Programs/Recommended' && req.method === 'GET') {
    record();
    return list(query.get('IsAiring') === 'true' ? [{ ...program, ChannelName: channel.Name, ChannelNumber: channel.Number,
      Type: 'LiveTvProgram', TimerId: timer?.Id }] : []);
  }
  if (path === 'LiveTv/Programs' && req.method === 'GET') {
    record();
    return list(query.get('ChannelIds') === channel.Id ? [{ ...program, TimerId: timer?.Id }] : []);
  }
  if (path === 'LiveTv/Timers/Defaults' && req.method === 'GET' && query.get('ProgramId') === program.Id) {
    record();
    return json(200, { ProgramId: program.Id, ChannelId: channel.Id, Name: program.Name, StartDate: program.StartDate,
      EndDate: program.EndDate, PrePaddingSeconds: 30, PostPaddingSeconds: 90 });
  }
  if (path === 'LiveTv/Timers' && req.method === 'POST') {
    if (timer || body?.Type !== 'Timer' || body.ProgramId !== program.Id || body.ChannelId !== channel.Id ||
        body.StartDate !== program.StartDate || body.EndDate !== program.EndDate ||
        body.PrePaddingSeconds !== 30 || body.PostPaddingSeconds !== 90) return json(400, {});
    timer = { ...body, Id: 'studio-recording', Status: 'New', ChannelName: channel.Name };
    record();
    return res.writeHead(204).end();
  }
  if (path === 'LiveTv/Timers' && req.method === 'GET') { record({ count: timer ? 1 : 0 }); return list(timer ? [timer] : []); }
  if (path === 'LiveTv/SeriesTimers' && req.method === 'GET') {
    record({ anyChannel: seriesRule.RecordAnyChannel });
    return list([seriesRule]);
  }
  if (path === 'LiveTv/SeriesTimers/' + seriesRule.Id) {
    if (req.method === 'GET') {
      seriesRule.PostPaddingSeconds = 135;
      record();
      res.setHeader('ETag', '"series-v2"');
      return json(200, seriesRule);
    }
    if (req.method === 'POST') {
      if (req.headers['if-match'] !== '"series-v2"') return json(412, {});
      if (body?.Id !== seriesRule.Id || body.RecordAnyChannel !== true || body.RecordNewOnly !== false ||
          body.SkipEpisodesInLibrary !== true || body.PostPaddingSeconds !== 135 ||
          body.Days?.join(',') !== 'Monday,Thursday') return json(400, {});
      seriesRule = body;
      record();
      return res.writeHead(204).end();
    }
  }
  if (timer && path === 'LiveTv/Timers/' + timer.Id && req.method === 'GET') {
    res.setHeader('ETag', '"single-v1"');
    record();
    return json(200, timer);
  }
  if (timer && path === 'LiveTv/Timers/' + timer.Id && req.method === 'DELETE') {
    if (req.headers['if-match'] !== '"single-v1"') return json(412, {});
    timer = undefined;
    record();
    return res.writeHead(204).end();
  }
  if (path === `Items/${channel.Id}/PlaybackInfo` && req.method === 'POST') {
    record();
    return json(200, { PlaySessionId: liveSession, MediaSources: [{ Id: 'studio-source', RequiresOpening: true, OpenToken: 'studio-open' }] });
  }
  if (path === 'LiveStreams/Open' && req.method === 'POST') {
    if (body?.OpenToken !== 'studio-open' || body.ItemId !== channel.Id || body.PlaySessionId !== liveSession) return json(400, {});
    if (tunedAt !== undefined) return json(409, {});
    tunedAt = Date.now();
    record();
    return json(200, { MediaSource: { Id: 'studio-source', LiveStreamId: lease, RequiresClosing: true,
      TranscodingSubProtocol: 'hls', TranscodingUrl: '/live/live.m3u8' } });
  }
  if (path === 'LiveStreams/MediaInfo' && req.method === 'POST') {
    if (tunedAt === undefined || body?.LiveStreamId !== lease) return json(400, {});
    record({ live: body.LiveStreamId });
    return json(200, { Id: 'studio-source', LiveStreamId: lease, MediaStreams: liveTracks });
  }
  if (/^Sessions\/Playing(?:\/Progress|\/Stopped)?$/.test(path) && req.method === 'POST') {
    const session = sessions.get(body?.ItemId);
    if (!session || body.PlaySessionId !== session.id || body.MediaSourceId !== session.source) return json(400, {});
    if (body.ItemId === channel.Id && (body.LiveStreamId !== lease || body.CanSeek !== false || tunedAt === undefined)) return json(400, {});
    record({ item: session.name, position: body.PositionTicks, paused: body.IsPaused, session: body.PlaySessionId,
      audio: body.AudioStreamIndex, subtitle: body.SubtitleStreamIndex, methodName: body.PlayMethod,
      volume: body.VolumeLevel, muted: body.IsMuted, occurrence: body.PlaylistItemId, queue: body.NowPlayingQueue,
      repeat: body.RepeatMode, order: body.PlaybackOrder });
    if (path.endsWith('/Stopped')) {
      if (body.ItemId === movieId) position = body.PositionTicks;
      if (body.ItemId === channel.Id) tunedAt = undefined;
      if (shorts.some(short => short.Id === body.ItemId)) session.id = '';
    }
    return res.writeHead(204).end();
  }
  return json(404, {});
});
server.on('upgrade', receiver.upgrade);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
await writeFile(join(output, 'port'), String(server.address().port));
