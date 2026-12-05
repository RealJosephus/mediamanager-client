import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { join } from 'node:path';

export function createEngineServer(engineDist, wasmDist = engineDist, serveFixture, tls) {
  const listener = async (req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    if (serveFixture && await serveFixture(pathname, req, res)) return;
    if (pathname === '/') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><div id="player" style="width:320px;height:180px"></div><script src="/avplayer/avplayer.js"></script>');
      return;
    }
    if (pathname === '/remux') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><script src="/avtranscoder/avtranscoder.js"></script>');
      return;
    }
    if (/^\/(avplayer|avtranscoder|decode|resample|stretchpitch)\/[\w.-]+\.(js|wasm)$/.test(pathname)) {
      try {
        const body = await readFile(join(pathname.endsWith('.wasm') ? wasmDist : engineDist, pathname.slice(1)));
        res.setHeader('Content-Type', pathname.endsWith('.js') ? 'text/javascript' : 'application/wasm');
        res.end(body);
        return;
      } catch (error) {
        if (error.code !== 'ENOENT') {
          res.writeHead(500).end();
          return;
        }
      }
    }
    res.writeHead(404).end();
  };
  return tls ? createSecureServer(tls, listener) : createServer(listener);
}
