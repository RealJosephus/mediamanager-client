import { EventEmitter } from 'node:events';

function wave(seconds) {
  const rate = 8000, samples = Math.round(rate * seconds), data = Buffer.alloc(44 + samples * 2);
  data.write('RIFF'); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28); data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34); data.write('data', 36); data.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(1000 * Math.sin(i * 2 * Math.PI * 220 / rate)), 44 + i * 2);
  return data;
}

/** Music-only routes shared by Chromium and the Windows libmpv acceptance case. */
export function createMusicFixture(user, token, introDuration = 0.7) {
  const [artist, album, intro, main, spoken] = [2, 3, 4, 5, 6].map(i => String(i).repeat(32));
  const files = new Map([[intro, wave(introDuration)], [main, wave(20)], [spoken, wave(42)]]);
  const reports = [], reads = [], opened = [], discReads = [], lyricReads = [];
  const events = new EventEmitter();
  let serial = 0;
  const plans = [], release = [];
  const fixture = { intro, main, spoken, reports, reads, opened, plans, release, discReads, lyricReads, events, lyrics: 'timed', respond };
  function respond(path, params, req, res, body) {
    const json = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (fixture.transcode && path === 'Audio/' + main + '/stream.mp3') {
      if (params.get('ApiKey') !== token) return json({}, 401);
      const encoded = fixture.transcode(files.get(main), Number(params.get('AudioBitrate')), Number(params.get('StartTimeTicks')));
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'none' });
      res.write(encoded.subarray(0, 4096));
      setTimeout(() => res.end(encoded.subarray(4096)), 150);
      return true;
    }
    if (fixture.transcode && path === 'Videos/ActiveEncodings' && req.method === 'DELETE') {
      release.push([...params.values()]);
      return res.writeHead(204).end();
    }
    const song = /^Audio\/(\d+)\/stream$/.exec(path)?.[1];
    if (files.has(song)) {
      if (params.get('ApiKey') !== token || params.get('Static') !== 'true' || params.get('MediaSourceId') !== song) return json({}, 401);
      if (req.method === 'HEAD') return res.writeHead(200, { 'Content-Type': 'audio/wav' }).end();
      if (fixture.elementOnly && req.headers['sec-fetch-dest'] === 'empty') return json({}, 403);
      const file = files.get(song);
      reads.push(song);
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), file.length - 1) : file.length - 1;
      if (start > end) return res.writeHead(416).end();
      return res.writeHead(range ? 206 : 200, { 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
        ...(range && { 'Content-Range': 'bytes ' + start + '-' + end + '/' + file.length }) }).end(file.subarray(start, end + 1));
    }
    const type = path === 'Users/' + user + '/Items' ? params.get('IncludeItemTypes') : undefined;
    const prepare = /^Items\/(\d+)\/PlaybackInfo$/.exec(path)?.[1];
    const lyrics = /^Audio\/(\d+)\/Lyrics$/.exec(path)?.[1];
    const report = path.startsWith('Sessions/Playing') && files.has(body?.ItemId);
    const bookCues = path === 'MediaSegments/' + spoken;
    if (path !== 'Artists' && type !== 'MusicAlbum' && type !== 'Audio' && type !== 'AudioBook' && !files.has(prepare) && !files.has(lyrics) && !report && !bookCues) return;
    if (!req.headers.authorization?.includes('Token="' + token + '"')) return json({}, 401);
    if (bookCues) return json({ Items: [{ ItemId: spoken, Type: 'Intro', StartTicks: 50_000_000, EndTicks: 180_000_000 }] });
    if (path === 'Artists') return json({ Items: [{ Id: artist, Type: 'MusicArtist', Name: 'The Quartet' }], TotalRecordCount: 1 });
    if (type === 'MusicAlbum' && params.get('ArtistIds') === artist) {
      return json({ Items: [{ Id: album, Type: 'MusicAlbum', Name: 'Two Sides', AlbumArtist: 'The Quartet' }], TotalRecordCount: 1 });
    }
    if (type === 'AudioBook' && params.get('Fields')?.includes('Chapters')) {
      return json({ Items: [{ Id: spoken, Type: 'AudioBook', Name: 'Tidal Reading', NormalizationGain: 12, RunTimeTicks: 420_000_000,
        UserData: { PlaybackPositionTicks: 170_000_000 }, Chapters: [
          { Name: 'Arrival', StartPositionTicks: 0 }, { Name: 'Return', StartPositionTicks: 250_000_000 },
        ] }], TotalRecordCount: 1 });
    }
    if (type === 'Audio' && params.get('ParentId') === album) {
      discReads.push(params.get('StartIndex'));
      return json({ Items: [
        { Id: main, Type: 'Audio', Name: 'Finale', IndexNumber: 1, ParentIndexNumber: 2, RunTimeTicks: 200_000_000 },
        { Id: intro, Type: 'Audio', Name: 'Prelude', IndexNumber: 1, ParentIndexNumber: 1, RunTimeTicks: Math.round(introDuration * 1e7) },
      ], TotalRecordCount: 2 });
    }
    if (files.has(lyrics)) {
      lyricReads.push(fixture.lyrics);
      if (fixture.lyrics === 'forbidden') return json({}, 403);
      if (fixture.lyrics === 'plain') return json({ Metadata: {}, Lyrics: [{ Text: 'Unmetered verse', Start: null }, { Text: 'Second stanza' }] });
      return json({ Metadata: {}, Lyrics: [{ Text: 'First light', Start: 0 },
        { Text: 'Last verse', Start: 82_500_000, Cues: [{ Position: 0, EndPosition: 4, Start: 82_500_000, End: 90_000_000 }] },
        { Text: 'Echo', Start: 92_500_000 }, { Text: 'Coda', Start: 185_000_000 }] });
    }
    if (files.has(prepare)) {
      opened.push(prepare);
      const PlaySessionId = String(++serial).padStart(32, 'f');
      plans.push({ ...body, PlaySessionId, released: release.length, lastReport: reports.at(-1) });
      const rate = fixture.transcode && body?.DeviceProfile?.MusicStreamingTranscodingBitrate;
      const transcode = rate ? { TranscodingContainer: 'mp3', TranscodingUrl: '/Audio/' + prepare + '/stream.mp3?'
        + new URLSearchParams({ AudioBitrate: String(rate), StartTimeTicks: String(body.StartTimeTicks), PlaySessionId }) } : {};
      return json({ PlaySessionId, MediaSources: [{ Id: prepare, Container: 'wav', ...transcode,
        HasSegments: prepare === spoken, ...(prepare === spoken && { RunTimeTicks: 420_000_000 }),
        SupportsDirectPlay: !rate, SupportsTranscoding: !!fixture.transcode, MediaStreams: [{ Type: 'Audio', Index: 0, Codec: 'pcm_s16le' }] }] });
    }
    if (report) {
      reports.push({ path: '/' + path, ...body });
      events.emit(path, body);
      return res.writeHead(204).end();
    }
    return json({ Items: [], TotalRecordCount: 0 });
  }
  return fixture;
}
