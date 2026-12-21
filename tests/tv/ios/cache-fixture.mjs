import { createServer } from 'node:https';
import { readFileSync, writeFileSync } from 'node:fs';

const [, , directory, portFile, picture, document] = process.argv;
const pdf = readFileSync(document);
const body = Buffer.alloc(512 * 1024, 97);
const server = createServer({
  cert: readFileSync(directory + '/server.crt'),
  key: readFileSync(directory + '/server.key'),
}, (request, response) => {
  const path = new URL(request.url, 'https://localhost').pathname;
  if (request.headers.cookie || request.headers.authorization || request.method !== 'GET') {
    response.writeHead(401).end();
    return;
  }
  switch (path) {
    case '/stable.pdf':
    case '/changed.pdf':
    case '/lost.pdf':
    case '/multipart.pdf': {
      const bounds = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '');
      const modified = 'Mon, 01 Jan 2024 12:00:00 GMT';
      const probe = request.headers.range === 'bytes=0-0';
      if (!bounds || !probe && request.headers['if-range'] !== modified) return response.writeHead(412).end();
      const start = Number(bounds[1]), end = Number(bounds[2]);
      if (start > end || end >= pdf.length) return response.writeHead(416).end();
      response.writeHead(206, {
        'Content-Range': 'bytes ' + start + '-' + end + '/' + pdf.length,
        'Content-Length': end + 1 - start,
        'Content-Type': path === '/multipart.pdf' ? 'multipart/byteranges; boundary=test' : 'application/pdf',
        'Last-Modified': modified,
        ...(probe || path !== '/lost.pdf' ? { ETag: !probe && path === '/changed.pdf' ? 'W/"rev2"' : 'W/"rev1"' } : {}),
      }).end(pdf.subarray(start, end + 1));
      return;
    }
    case '/Cached.png':
      response.writeHead(200, { 'Content-Type': 'image/png' }).end(readFileSync(picture));
      return;
    case '/Login.png':
      response.writeHead(200, { 'Content-Type': 'text/html' }).end('<html><body>Please sign in</body></html>');
      return;
    case '/redirect':
      response.writeHead(302, { Location: '/chunked', 'Set-Cookie': 'session=unexpected' }).end();
      return;
    case '/downgrade':
      response.writeHead(302, { Location: 'http://127.0.0.1:1/insecure' }).end();
      return;
    case '/chunked':
      response.writeHead(200, { 'Transfer-Encoding': 'chunked' });
      response.write(body.subarray(0, 2048));
      response.end(body.subarray(2048));
      return;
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
server.listen(0, '127.0.0.1', () => writeFileSync(portFile, String(server.address().port)));
