import { createHash } from 'node:crypto';

// Serve the same user-scoped directory to the bytecode driver and TV release app.
export function directoryFixture(video, audio, timed = false) {
  const name = 'Sea #2';
  const token = 'tv-directory-token';
  const password = createHash('sha256').update('tv-files-https://github.com/alist-org/alist').digest('hex');
  const files = [
    [name + '.mkv', video, 'video/x-matroska'],
    [name + '.fr.flac', audio, 'audio/flac'],
    [name + '.es.srt', Buffer.from('1\n00:00:00,000 --> 00:00:55,000\nEl mar\n\n'), 'application/x-subrip'],
    [name + '.xml', Buffer.from('<i><d p="1,5,25,65535,0,0,1,1">Tide</d></i>'), 'application/xml'],
  ];
  const entries = files.map(([name, data], index) => ({
    name, is_dir: false, size: data.length, sign: 'file_' + index + ':0', modified: '2026-04-04T20:01:00Z',
  }));
  const tickets = new Map();
  let active;
  function signMovie() {
    // Let the first renewal succeed. The next one must retain the old
    // cutoff until it expires. A new play session can then reauthorize.
    const now = Date.now();
    if (active && (active.phase === 3 || active.phase === 2 && now < active.until)) return active.sign;
    const phase = active ? active.phase + 1 : 1;
    const seconds = Math.max(Math.ceil(now / 1000) + [0, 28, 16, 180][phase], (active?.until ?? 0) / 1000 + 1);
    const sign = 'movie_' + phase + ':' + seconds;
    tickets.set(sign, { sign, phase, until: seconds * 1000 });
    return sign;
  }
  return function respond(req, res, path, body, record) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (code, data) => {
      record({ code });
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code, data }));
    };
    const auth = req.headers.authorization;
    if (path === 'api/auth/login/hash' && req.method === 'POST' && !auth &&
      body?.username === 'viewer' && body.password === password && body.otp_code === '') return json(200, { token });
    if (path.startsWith('api/')) {
      if (auth !== token) return json(401);
      if (path === 'api/me' && req.method === 'GET') return json(200, {
        id: 8, username: 'viewer', disabled: false, base_path: '/Viewer #1', role: 0,
      });
      if (path === 'api/auth/logout' && req.method === 'GET') return json(200);
      if (path === 'api/fs/list' && req.method === 'POST' && body?.page === 1 && body.password === '' && body.refresh === false) {
        if (body.path === '/') return json(200, { total: 1, content: [{ name: 'Café', size: -1, is_dir: true }] });
        if (body.path === '/Café' && body.per_page >= entries.length) {
          const content = timed ? [...entries, { ...entries[0], name: 'Timed.mkv', sign: signMovie() }] : entries;
          return json(200, { total: content.length, content });
        }
      }
      return json(403);
    }
    const signedMovie = timed && decodeURIComponent(path) === 'd/Viewer #1/Café/Timed.mkv';
    const index = signedMovie ? 0 : files.findIndex(([file]) => 'd/Viewer #1/Café/' + file === decodeURIComponent(path));
    const sign = url.searchParams.get('sign');
    const ticket = signedMovie ? tickets.get(sign) : undefined;
    const at = Date.now();
    if (index < 0 || !['HEAD', 'GET'].includes(req.method) || auth || req.headers.cookie ||
      (signedMovie ? !ticket || ticket.until <= at : sign !== entries[index].sign)) {
      record({ status: 403, signedMovie, at, phase: ticket?.phase, until: ticket?.until });
      return res.writeHead(403).end();
    }
    const [, bytes, type] = files[index];
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const from = range ? Number(range[1]) : 0;
    const to = Math.min(range?.[2] ? Number(range[2]) : bytes.length - 1, bytes.length - 1);
    if (from > to) return res.writeHead(416, { 'Content-Range': 'bytes */' + bytes.length }).end();
    if (ticket) {
      if (req.method === 'GET' && (!active || active.phase < ticket.phase)) active = ticket;
      record({ signedMovie, at, phase: ticket.phase, until: ticket.until, from, to });
    } else record({ index, from, to });
    res.writeHead(range ? 206 : 200, { 'Accept-Ranges': 'bytes', 'Content-Length': to - from + 1, 'Content-Type': type,
      ...range && { 'Content-Range': 'bytes ' + from + '-' + to + '/' + bytes.length } });
    res.end(req.method === 'HEAD' ? undefined : bytes.subarray(from, to + 1));
  };
}
