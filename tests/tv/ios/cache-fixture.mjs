import { createHash } from 'node:crypto';
import { createServer as createProxy } from 'node:http';
import { createServer } from 'node:https';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';

const [, , directory, portFile, picture, document] = process.argv;
const pdf = readFileSync(document);
const body = Buffer.alloc(512 * 1024, 97);
const network = join(dirname(portFile), 'network');
function completedRequests() {
  return readFileSync(join(network, 'requests.jsonl'), 'utf8').split('\n').slice(0, -1);
}
const server = createServer({
  cert: readFileSync(directory + '/server.crt'),
  key: readFileSync(directory + '/server.key'),
}, (request, response) => {
  const { pathname: path, searchParams } = new URL(request.url, 'https://localhost');
  const command = path === '/test-receiver' && request.method === 'POST';
  if (request.headers.cookie || request.headers.authorization || request.headers['proxy-authorization'] || request.method !== 'GET' && !command) {
    response.writeHead(401).end();
    return;
  }
  switch (path) {
    case '/test-receiver': {
      // The separate UI test process uses its trusted loopback TLS endpoint.
      // Observe capabilities from the server log and send every command over
      // the same account socket used by Android TV.
      if (!command) {
        const last = completedRequests().findLast(row => row.includes('Sessions/Capabilities/Full"') && row.includes('"commands":'));
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          .end(JSON.stringify(last ? JSON.parse(last).commands : []));
        return;
      }
      const action = searchParams.get('action');
      if (!['play', 'pause', 'stats', 'osd', 'audio', 'stop'].includes(action)) return response.writeHead(400).end();
      const port = Number(readFileSync(join(network, 'port'), 'utf8'));
      fetch('http://127.0.0.1:' + port + '/library/test-receiver', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
      }).then(result => response.writeHead(result.status).end(), () => response.writeHead(502).end());
      return;
    }
    case '/signed-movie-clock': {
      // Observe only completed request-log entries. Do not fetch a movie
      // from the test process or expose a signed URL to the UI test.
      const entries = completedRequests();
      const line = entries.findLast(row => row.includes('"signedMovie":true') && row.includes('"method":"GET"'));
      const media = line && JSON.parse(line);
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify({
        phase: media?.status ? -1 : media?.phase ?? 0, remaining: media ? Math.max(0, media.until - Date.now()) : 0,
      }));
      return;
    }
    case '/login.pdf':
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('Please sign in');
      return;
    case '/stable.pdf':
    case '/quoted.pdf':
    case '/tags.pdf':
    case '/dates.pdf':
    case '/unsigned.pdf':
    case '/error.pdf':
    case '/vendor.pdf':
    case '/mixed.pdf':
    case '/changed.pdf':
    case '/lost.pdf':
    case '/multipart.pdf': {
      const bounds = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '');
      const modified = 'Mon, 01 Jan 2024 12:00:00 GMT';
      const probe = request.headers.range === 'bytes=0-0';
      const expected = path === '/quoted.pdf' ? '"book,one"' : modified;
      if (!bounds || !probe && request.headers['if-range'] !== expected) return response.writeHead(412).end();
      const start = Number(bounds[1]), end = Number(bounds[2]);
      if (start > end || end >= pdf.length) return response.writeHead(416).end();
      response.writeHead(206, {
        'Content-Range': 'bytes ' + start + '-' + end + '/' + (path === '/unsigned.pdf' ? '+' : '') + pdf.length,
        'Content-Length': end + 1 - start,
        'Content-Type': path === '/multipart.pdf' ? 'multipart/byteranges; boundary=test'
          : path === '/quoted.pdf' ? 'application/pdf; note="colour, edition"'
          : path === '/error.pdf' && !probe ? 'Application/Problem+JSON; charset=UTF-8'
          : path === '/vendor.pdf' ? 'application/vnd.api+json; charset=UTF-8'
          : path === '/mixed.pdf' ? 'application/pdf, text/html' : 'application/pdf',
        'Last-Modified': path === '/dates.pdf' ? modified + ', ' + modified : modified,
        ...(probe || path !== '/lost.pdf' ? { ETag: path === '/quoted.pdf' ? expected : path === '/tags.pdf' ? 'W/"rev1", W/"rev2"'
          : !probe && path === '/changed.pdf' ? 'W/"rev2"' : 'W/"rev1"' } : {}),
      }).end(pdf.subarray(start, end + 1));
      return;
    }
    case '/Cached.png':
      response.writeHead(200, { 'Content-Type': 'image/png' }).end(readFileSync(picture));
      return;
    case '/Login.png':
      response.writeHead(200, { 'Content-Type': 'text/html' }).end('<html><body>Please sign in</body></html>');
      return;
    case '/delivery':
      response.writeHead(302, { Location: '/complete' }).end('review');
      return;
    case '/redirect':
      response.writeHead(302, { Location: '/chunked', 'Set-Cookie': 'session=unexpected' }).end();
      return;
    case '/downgrade':
      response.writeHead(302, { Location: 'http://127.0.0.1:1/insecure' }).end();
      return;
    case '/chunked':
      response.writeHead(200, { 'Transfer-Encoding': 'chunked', 'Content-Type': 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"' });
      response.write(body.subarray(0, 2048));
      response.end(body.subarray(2048));
      return;
    case '/joined':
    case '/unterminated':
    case '/multipart':
    case '/problem':
    case '/hls':
    case '/dash':
    case '/playlist': {
      const field = {
        '/joined': 'video/mp4, application/octet-stream', '/unterminated': 'video/mp4; codecs="invalid',
        '/multipart': 'multipart/byteranges; boundary=example', '/problem': 'application/problem+json',
        '/hls': 'application/vnd.apple.mpegurl', '/dash': 'application/dash+xml', '/playlist': 'audio/x-scpls',
      }[path];
      response.writeHead(200, { 'Content-Type': field, 'Content-Length': body.length }).end(body);
      return;
    }
    case '/complete':
      response.writeHead(200, { 'Content-Length': body.length }).end(body);
      return;
    case '/partial':
      response.writeHead(206).end(body);
      return;
    case '/range':
      response.writeHead(200, { 'Content-Range': 'bytes 0-5/100' }).end('prefix');
      return;
    case '/short':
      response.writeHead(200, { 'Content-Length': body.length * 2, Connection: 'close' }).end(body);
      return;
    case '/empty':
      response.writeHead(200).end();
      return;
    case '/slow': {
      response.writeHead(200, { 'Transfer-Encoding': 'chunked' });
      const interval = setInterval(() => response.write(body.subarray(0, 16384)), 40);
      response.on('close', () => clearInterval(interval));
      return;
    }
    default:
      response.writeHead(403).end('denied');
  }
});
server.on('upgrade', (request, socket) => {
  socket.on('error', () => {});
  if (request.url !== '/events' || request.headers['proxy-authorization'] || !request.headers['sec-websocket-key']) {
    return socket.destroy();
  }
  const key = request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  const accept = createHash('sha1').update(key).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.write(Buffer.from([0x81, 2, 0x6f, 0x6b]));
  socket.on('data', () => socket.end());
});

// No DNS records exist for the fixture host. A successful response proves
// URLSession actually used this authenticated tunnel and retained host TLS.
const proxy = createProxy((_, response) => response.writeHead(400).end());
const authorization = 'Basic ' + Buffer.from('fixture:token').toString('base64');
proxy.on('connect', (request, client, head) => {
  client.on('error', () => {});
  if (request.headers['proxy-authorization'] !== authorization) {
    return client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="MediaManager"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  }
  if (!['tv-proxy.invalid:443', 'tv-mismatch.invalid:443'].includes(request.url)) return client.destroy();
  const upstream = connect(server.address().port, '127.0.0.1', () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on('error', () => client.destroy());
  client.on('close', () => upstream.destroy());
});
server.listen(0, '127.0.0.1', () => proxy.listen(0, '127.0.0.1', () => {
  writeFileSync(join(dirname(portFile), 'tv-proxy-port.txt'), String(proxy.address().port));
  writeFileSync(portFile, String(server.address().port));
}));
