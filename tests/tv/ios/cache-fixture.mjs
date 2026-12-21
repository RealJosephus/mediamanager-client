import { createServer } from 'node:https';
import { readFileSync, writeFileSync } from 'node:fs';

const [, , directory, portFile, picture] = process.argv;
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
