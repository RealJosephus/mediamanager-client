import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { createEngineServer } from '../browser/engine-server.mjs';

export async function serveMobileFixture(engine, port = 0) {
  const media = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=12', '-t', '3', '-an',
    '-c:v', 'libx264', '-profile:v', 'baseline', '-threads', '1', '-pix_fmt', 'yuv420p',
    '-flags:v', '+bitexact', '-fflags', '+bitexact', '-movflags', '+empty_moov+default_base_moof+frag_keyframe', '-f', 'mp4', 'pipe:1']);
  const modules = new Map(), requests = new Map(), receipts = new Map();
  for (const name of ['native-playback', 'playback-presentation']) {
    const code = await readFile(new URL(`../../packages/libmedia-custom/src/${name}.ts`, import.meta.url), 'utf8');
    modules.set(`/modules/${name}.ts`, stripTypeScriptTypes(code));
  }
  modules.set('/scenario.mjs', await readFile(new URL('./playback-page.mjs', import.meta.url)));
  const server = createEngineServer(engine, engine, async (path, req, res) => {
    requests.set(path, (requests.get(path) ?? 0) + 1);
    if (path === '/scenario') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }).end('<!doctype html>' +
        '<meta name="viewport" content="width=device-width, initial-scale=1"><body style="margin:0">' +
        '<main style="width:100%;height:160px"></main><button disabled>Play twenty titles</button><output></output>' +
        '<script>window.mobileErrors=[];addEventListener("error",e=>mobileErrors.push(e.message||"Resource: "+e.target?.src),true);' +
        'addEventListener("unhandledrejection",e=>mobileErrors.push(String(e.reason)))</script>' +
        '<script type="module" src="/scenario.mjs"></script>');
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
      const receipt = JSON.parse(Buffer.concat(parts));
      receipts.set(receipt.device, receipt);
      res.writeHead(204).end();
    } else return false;
    return true;
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  return { port: server.address().port, sha256: createHash('sha256').update(media).digest('hex'),
    requests: () => Object.fromEntries(requests), receipts,
    async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}
