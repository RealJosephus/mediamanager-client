import { createHash } from 'node:crypto';

// Serve the same user-scoped directory to the bytecode driver and TV release app.
export function directoryFixture(video, audio) {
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
        if (body.path === '/Café' && body.per_page >= entries.length) return json(200, { total: entries.length, content: entries });
      }
      return json(403);
    }
    const index = files.findIndex(([file]) => 'd/Viewer #1/Café/' + file === decodeURIComponent(path));
    if (index < 0 || !['HEAD', 'GET'].includes(req.method) || auth || req.headers.cookie ||
      url.searchParams.get('sign') !== entries[index].sign) {
      record({ status: 403 });
      return res.writeHead(403).end();
    }
    const [, bytes, type] = files[index];
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const from = range ? Number(range[1]) : 0;
    const to = Math.min(range?.[2] ? Number(range[2]) : bytes.length - 1, bytes.length - 1);
    if (from > to) return res.writeHead(416, { 'Content-Range': 'bytes */' + bytes.length }).end();
    record({ index, from, to });
    res.writeHead(range ? 206 : 200, { 'Accept-Ranges': 'bytes', 'Content-Length': to - from + 1, 'Content-Type': type,
      ...range && { 'Content-Range': 'bytes ' + from + '-' + to + '/' + bytes.length } });
    res.end(req.method === 'HEAD' ? undefined : bytes.subarray(from, to + 1));
  };
}
