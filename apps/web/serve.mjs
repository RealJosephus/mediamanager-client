import { access } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendFile, serveEngine } from './engine-assets.mjs';

const dist = fileURLToPath(new URL('./dist/', import.meta.url));
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.md': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const shell = new Set(['/index.html', '/sw.js', '/manifest.webmanifest', '/LICENSE', '/THIRD-PARTY-NOTICES.md', '/app-icon.svg', '/app-icon-180.png', '/app-icon-192.png', '/app-icon-512.png']);

export async function createPlayerServer() {
  await access(join(dist, 'index.html'));
  return createServer(async (request, response) => {
    response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Frame-Options', 'DENY');
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    try {
      const { pathname } = new URL(request.url, 'http://localhost');
      if (await serveEngine(pathname, request, response)) return;
      const path = pathname === '/' ? '/index.html' : pathname;
      const asset = /^\/assets\/[\w.-]+\.(js|css|wasm|woff2)$/.test(path);
      const reader = /^\/readers\/(?:pdf|archive)\/(?:[\w.-]+\/)?[\w.-]+$/.test(path);
      if (asset || reader || shell.has(path)) {
        response.setHeader('Cache-Control', asset ? 'public, max-age=31536000, immutable' : 'no-cache');
        const mime = types[extname(path)] ?? (path.endsWith('/LICENSE') ? 'text/plain; charset=utf-8' : 'application/octet-stream');
        if (await sendFile(join(dist, path.slice(1)), mime, request, response)) return;
      }
      response.writeHead(404).end();
    } catch (error) {
      console.error('Cannot serve the player asset', error);
      if (response.headersSent) response.destroy();
      else response.writeHead(500).end();
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = process.env.HOST || '127.0.0.1', port = Number(process.env.PORT ?? 4173);
  const server = await createPlayerServer();
  server.listen(port, host, () => {
    const address = server.address();
    console.log('MediaManager is listening at http://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + address.port);
  });
}
