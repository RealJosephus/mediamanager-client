import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preparedRevision } from '../../packages/libmedia-custom/player-build.mjs';
import { setIsolationHeaders } from './isolation-headers.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const revision = preparedRevision();
const build = resolve(root, '.test-input/web-engine', revision ?? 'unprepared');
function installedDirectory(configured, fallback) {
  if (!configured) return resolve(build, fallback);
  return existsSync(resolve(configured)) ? resolve(configured) : resolve(root, configured);
}
const dist = installedDirectory(process.env.LIBMEDIA_DIST, 'libmedia/dist');
const codecs = installedDirectory(process.env.WASM_DIST, 'wasm');
const releaseHash = process.env.MM_RELEASE_CODEC_HASH;
if (releaseHash && !/^[a-f0-9]{64}$/.test(releaseHash)) throw Error('Invalid release codec digest');
const bundle = resolve(dist, 'avplayer/avplayer.js');
const pgs = resolve(dist, 'avplayer/pgs.js');
const playerRevision = process.env.LIBMEDIA_DIST && !process.env.MM_LIBMEDIA_REVISION && existsSync(bundle)
  ? createHash('sha256').update(readFileSync(bundle)).update(existsSync(pgs) ? readFileSync(pgs) : '').digest('hex')
  : revision ?? 'unprepared';
export const enginePath = 'engine/' + playerRevision + (releaseHash ? '-' + releaseHash : '') + '/';
const playerAsset = /^(avplayer\/[\w.-]+\.js|(decode|resample|scale|stretchpitch)\/[\w.-]+\.wasm)$/;

/** Inventory only the runtime files this installation actually serves. */
export async function offlineEngineFiles() {
  const files = new Set();
  for (const dir of ['avplayer', 'decode', 'resample', 'scale', 'stretchpitch']) {
    for (const base of dir === 'avplayer' ? [dist] : [dist, codecs]) {
      try {
        for (const entry of await readdir(resolve(base, dir), { withFileTypes: true })) {
          const path = dir + '/' + entry.name;
          if (entry.isFile() && playerAsset.test(path)) files.add(path);
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  return [...files].sort();
}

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

export async function serveEngine(path, request, response, packagedDist) {
  const packagedPath = packagedDist && /^\/(engine\/[a-f0-9]{40}-[a-f0-9]{64}\/)/.exec(path)?.[1];
  const prefix = packagedPath || enginePath;
  if (!path.startsWith('/' + prefix)) return false;
  const asset = path.slice(prefix.length + 1);
  if (playerAsset.test(asset) && ['HEAD', 'GET'].includes(request.method)) {
    const wasm = asset.endsWith('.wasm');
    const mime = wasm ? 'application/wasm' : 'text/javascript';
    response.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    const bases = packagedPath ? [] : wasm ? [codecs, dist] : [dist];
    if (packagedDist) bases.unshift(resolve(packagedDist, prefix));
    for (const base of bases) if (await sendFile(resolve(base, asset), mime, request, response)) return true;
  }
  response.writeHead(404).end();
  return true;
}

/** Use the same versioned engine URLs in the development, preview and standalone servers. */
export function attachEngine(server) {
  server.middlewares.use((request, response, next) => {
    setIsolationHeaders(request, response);
    const path = new URL(request.url, 'http://localhost').pathname;
    serveEngine(path, request, response).then(sent => { if (!sent) next(); }, next);
  });
}
