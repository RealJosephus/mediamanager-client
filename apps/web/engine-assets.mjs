import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { playerRevision } from '../../packages/libmedia-custom/player-build.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const build = resolve(root, '.test-input/web-engine', playerRevision);
const dist = process.env.LIBMEDIA_DIST ? resolve(process.env.LIBMEDIA_DIST) : resolve(build, 'libmedia/dist');
const codecs = process.env.WASM_DIST ? resolve(process.env.WASM_DIST) : resolve(build, 'wasm');
export const enginePath = 'engine/' + playerRevision + '/';

export async function sendFile(file, type, request, response) {
  let info;
  try { info = await stat(file); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
  if (!info.isFile()) return false;
  response.writeHead(200, { 'Content-Type': type, 'Content-Length': info.size });
  if (request.method === 'HEAD') response.end();
  else {
    const stream = createReadStream(file);
    stream.on('error', error => response.destroy(error));
    response.once('close', () => stream.destroy());
    stream.pipe(response);
  }
  return true;
}

export async function serveEngine(path, request, response) {
  if (!path.startsWith('/' + enginePath)) return false;
  const asset = path.slice(enginePath.length + 1);
  if (/^(avplayer\/[\w.-]+\.js|(decode|resample|scale|stretchpitch)\/[\w.-]+\.wasm)$/.test(asset) && ['HEAD', 'GET'].includes(request.method)) {
    const wasm = asset.endsWith('.wasm');
    const mime = wasm ? 'application/wasm' : 'text/javascript';
    response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    for (const base of wasm ? [codecs, dist] : [dist]) if (await sendFile(resolve(base, asset), mime, request, response)) return true;
  }
  response.writeHead(404).end();
  return true;
}

/** Use the same versioned engine URLs in the development, preview and standalone servers. */
export function attachEngine(server) {
  server.middlewares.use((request, response, next) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    serveEngine(path, request, response).then(sent => { if (!sent) next(); }, next);
  });
}
