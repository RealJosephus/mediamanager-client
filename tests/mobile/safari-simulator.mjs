import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngineServer } from '../browser/engine-server.mjs';

const listing = JSON.parse(execFileSync('xcrun', ['simctl', 'list', 'devices', 'available', '-j']));
const runtimes = Object.keys(listing.devices).filter(id => id.includes('.iOS-')).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
function deviceFor(family) {
  for (const runtime of runtimes) {
    const device = listing.devices[runtime].find(item => item.name.startsWith(family) && item.isAvailable);
    if (device) return { ...device, runtime };
  }
  throw Error(`No available ${family} in ${runtimes.join(', ')}`);
}

const devices = ['iPhone', 'iPad'].map(deviceFor);
const work = await mkdtemp(join(tmpdir(), 'mediamanager-safari-'));
const modules = new Map(), pending = new Map(), visits = new Map();
let server;
try {
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=12', '-t', '3', '-an',
    '-c:v', 'libx264', '-profile:v', 'baseline', '-threads', '1', '-pix_fmt', 'yuv420p',
    '-flags:v', '+bitexact', '-fflags', '+bitexact', '-movflags', '+faststart', join(work, 'movie.mp4')]);
  const media = await readFile(join(work, 'movie.mp4'));
  const digest = createHash('sha256').update(media).digest('hex');
  for (const name of ['native-playback', 'playback-presentation']) {
    const code = await readFile(new URL(`../../packages/libmedia-custom/src/${name}.ts`, import.meta.url), 'utf8');
    modules.set(`/modules/${name}.ts`, stripTypeScriptTypes(code));
  }
  modules.set('/scenario.mjs', await readFile(new URL('./safari-page.mjs', import.meta.url)));
  server = createEngineServer(process.env.LIBMEDIA_DIST, undefined, async (path, req, res) => {
    if (path === '/scenario') {
      const device = new URL(req.url, 'http://localhost').searchParams.get('device');
      visits.set(device, (visits.get(device) ?? 0) + 1);
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }).end('<!doctype html>' +
        '<meta name="viewport" content="width=device-width, initial-scale=1"><main style="width:100%;height:160px"></main>' +
        '<output>Starting playback</output><script type="module" src="/scenario.mjs"></script>');
    } else if (modules.has(path)) res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(modules.get(path));
    else if (path === '/movie.mp4') {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(Number(range[2]), media.length - 1) : media.length - 1;
      if (start > end) res.writeHead(416, { 'Content-Range': `bytes */${media.length}` }).end();
      else {
        if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${media.length}`);
        res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 })
          .end(req.method === 'HEAD' ? undefined : media.subarray(start, end + 1));
      }
    } else if (path === '/receipt' && req.method === 'POST') {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const result = JSON.parse(Buffer.concat(parts));
      res.writeHead(204).end(); pending.get(result.device)?.(result);
    } else return false;
    return true;
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  for (const device of devices) {
    const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { stdio: 'inherit', timeout: 240000 });
    console.log(`Starting ${device.name} (${device.runtime})`);
    try {
      simctl('bootstatus', device.udid, '-b');
      const url = `http://127.0.0.1:${server.address().port}/scenario?device=${device.udid}`;
      let timeout;
      const receipt = new Promise((resolve, reject) => {
        pending.set(device.udid, resolve);
        timeout = setTimeout(() => reject(Error(`No Safari result from ${device.name}, scenario opens: ${visits.get(device.udid) ?? 0}`)), 90000);
      });
      try {
        const opening = spawn('xcrun', ['simctl', 'openurl', device.udid, url], { stdio: 'inherit' });
        const launched = new Promise((resolve, reject) => {
          opening.once('error', reject); opening.once('exit', code => code === 0 ? resolve() : reject(Error('Cannot launch Safari')));
        });
        const [result] = await Promise.all([receipt, launched]);
        console.log(JSON.stringify({ simulator: device.name, runtime: device.runtime, sha256: digest, visits: visits.get(device.udid), ...result }));
        assert.deepEqual(result.errors, []);
        assert.equal(visits.get(device.udid), 1);
        assert.equal(result.completed, 20); assert.equal(result.directHeaps, 0);
        assert.equal(result.audioSession, 'playback'); assert.equal(result.mediaState, 'playing');
        assert.equal(result.standaloneIDL, true); assert.equal(result.orientationIDL, true); assert.equal(result.managedSource, true);
        assert.ok(result.heap.maximum >= 8192 && result.heap.maximum <= 16384);
        assert.ok(result.heap.initial >= 256 && result.heap.initial <= 512);
        assert.equal(result.heap.bytes, result.heap.initial * 65536);
      } finally { clearTimeout(timeout); pending.delete(device.udid); }
    } finally { if (device.state !== 'Booted') simctl('shutdown', device.udid); }
  }
} finally {
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  await rm(work, { recursive: true, force: true });
}
