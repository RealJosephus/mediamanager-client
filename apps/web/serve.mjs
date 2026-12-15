import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendFile, serveEngine } from './engine-assets.mjs';
import { setIsolationHeaders } from './isolation-headers.mjs';
import { publicAssets } from './public-assets.mjs';

const defaultDist = fileURLToPath(new URL('./dist/', import.meta.url));
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json',
  '.glsl': 'text/plain; charset=utf-8', '.wgsl': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/vnd.microsoft.icon' };
const shell = new Set(['/index.html', '/sw.js', '/LICENSE', '/THIRD-PARTY-NOTICES.md', ...publicAssets.map(name => '/' + name)]);

export async function createPlayerServer(dist = defaultDist) {
  await access(join(dist, 'index.html'));
  const inventory = await readFile(join(dist, 'plugins', 'assets.json'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '[]';
    throw error;
  });
  const pluginFiles = new Map();
  for (const path of JSON.parse(inventory)) {
    if (typeof path !== 'string' || !path.startsWith('plugins/') ||
      path.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/.test(part))) {
      throw new Error('Invalid packaged plugin asset path');
    }
    pluginFiles.set('/' + path.split('/').map(encodeURIComponent).join('/'), path);
  }
  return createServer(async (request, response) => {
    setIsolationHeaders(request, response);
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
      if (await serveEngine(pathname, request, response, dist)) return;
      const path = pathname === '/' ? '/index.html' : pathname;
      const pluginFile = pluginFiles.get(path);
      if (pluginFile) {
        response.setHeader('Cache-Control', 'no-cache');
        if (await sendFile(join(dist, pluginFile), types[extname(pluginFile)] ?? 'application/octet-stream', request, response)) return;
      }
      const asset = /^\/assets\/[\w.-]+\.(js|css|wasm|woff2|ico|svg)$/.test(path)
        || /^\/assets\/page-[a-f0-9]{64}\.txt$/.test(path)
        || path === '/assets/noto-sans-sc-LICENSE.txt';
      const reader = /^\/readers\/(?:pdf|archive)\/(?:[\w.-]+\/)?[\w.-]+$/.test(path);
      if (path.startsWith('/spatial-depth/')) {
        const parts = decodeURIComponent(path.slice(1)).split('/');
        if (parts.every(p => p && p !== '.' && p !== '..' && !/[\\:\x00]/.test(p))
          && (path === '/spatial-depth/catalog.json' || /\.m?js$/i.test(path))) {
          if (await sendFile(join(dist, ...parts), path.endsWith('.json') ? 'application/json' : 'text/javascript', request, response)) return;
        }
      }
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
