import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pin from '../../packages/libmedia-custom/engine.json' with { type: 'json' };

const root = fileURLToPath(new URL('../../', import.meta.url));
const build = resolve(root, '.test-input/web-engine', pin.revision);
const dist = process.env.LIBMEDIA_DIST ? resolve(process.env.LIBMEDIA_DIST) : resolve(build, 'libmedia/dist');
const codecs = process.env.WASM_DIST ? resolve(process.env.WASM_DIST) : resolve(build, 'wasm');

/** Mount the pinned decoder package on the same origin in both development and preview. */
export function attachEngine(server) {
  server.middlewares.use('/engine', async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname.slice(1);
    if (!/^(avplayer|decode|resample|scale|stretchpitch)\/[\w.-]+\.(js|wasm)$/.test(path) || !['HEAD', 'GET'].includes(request.method)) {
      response.writeHead(404).end(); return;
    }
    const wasm = path.endsWith('.wasm');
    for (const base of wasm ? [codecs, dist] : [dist]) {
      const file = resolve(base, path);
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile()) continue;
      response.writeHead(200, { 'Content-Type': wasm ? 'application/wasm' : 'text/javascript', 'Content-Length': info.size });
      if (request.method === 'HEAD') response.end();
      else {
        const stream = createReadStream(file);
        stream.on('error', error => response.destroy(error));
        response.once('close', () => stream.destroy()); stream.pipe(response);
      }
      return;
    }
    response.writeHead(404).end();
  });
}
