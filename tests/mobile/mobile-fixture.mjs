import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { createEngineServer } from '../browser/engine-server.mjs';

export async function serveMobileFixture(engine, port = 0, tls) {
  const media = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=12', '-t', '3', '-an',
    '-c:v', 'libx264', '-profile:v', 'baseline', '-threads', '1', '-pix_fmt', 'yuv420p',
    '-flags:v', '+bitexact', '-fflags', '+bitexact', '-movflags', '+empty_moov+default_base_moof+frag_keyframe', '-f', 'mp4', 'pipe:1']);
  const receiver = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', 'pipe:0', '-vf', 'scale=96:54', '-an',
    '-c:v', 'libx264', '-profile:v', 'baseline', '-threads', '1', '-flags:v', '+bitexact', '-fflags', '+bitexact',
    '-f', 'mpegts', 'pipe:1'], { input: media });
  const modules = new Map(), requests = new Map(), receipts = new Map();
  for (const name of ['native-playback', 'playback-presentation']) {
    const code = await readFile(new URL(`../../packages/libmedia-custom/src/${name}.ts`, import.meta.url), 'utf8');
    modules.set(`/modules/${name}.ts`, stripTypeScriptTypes(code));
  }
  modules.set('/scenario.mjs', await readFile(new URL('./playback-page.mjs', import.meta.url)));
  modules.set('/safari-managed-playback.mjs', await readFile(new URL('./safari-managed-playback.mjs', import.meta.url)));
  const manifest = JSON.parse(await readFile(new URL('../../apps/web/public/manifest.webmanifest', import.meta.url), 'utf8'));
  const appIcons = manifest.icons.map(({ src }) => src.slice(2));
  const icons = new Map(await Promise.all(['app-icon-180.png', ...appIcons].map(async file => {
    const name = '/' + file;
    return [name, await readFile(new URL('../../apps/web/public' + name, import.meta.url))];
  })));
  const worker = await readFile(new URL('../../apps/web/src/offline-worker.js', import.meta.url), 'utf8');
  const server = createEngineServer(engine, engine, async (path, req, res) => {
    requests.set(path, (requests.get(path) ?? 0) + 1);
    const device = new URL(req.url, 'http://localhost').searchParams.get('device');
    const family = ['iPhone', 'iPad', 'android'].includes(device) ? device : 'unknown';
    if (path === '/launch') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }).end(
        '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<a href="/scenario?device=' + family + '">Open playback test</a>');
    } else if (path === '/scenario') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }).end('<!doctype html>' +
        '<title>MM Playback</title><meta name="apple-mobile-web-app-title" content="MM Playback">' +
        '<meta name="apple-mobile-web-app-capable" content="yes"><link rel="apple-touch-icon" href="/app-icon-180.png">' +
        '<link rel="manifest" href="/manifest.webmanifest?device=' + family + '">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<style>body{margin:0}button,p{font:18px system-ui;margin:8px}button{min-height:44px}</style><body>' +
        '<main style="width:100%;height:160px"></main><button disabled>Loading player</button><p aria-live="polite"></p>' +
        '<script>window.mobileErrors=[];addEventListener("error",e=>mobileErrors.push(e.message||"Resource: "+e.target?.src),true);' +
        'addEventListener("unhandledrejection",e=>mobileErrors.push(String(e.reason)))</script>' +
        (family === 'android' ? '<script>addEventListener("beforeinstallprompt",event=>{event.preventDefault();' +
          'const button=document.createElement("button");button.textContent="Install MM Playback";' +
          'button.onclick=()=>{event.prompt();button.remove()};document.body.append(button)},{once:true})</script>' : '') +
        '<script type="module" src="/scenario.mjs"></script>');
    } else if (path === '/manifest.webmanifest') {
      res.writeHead(200, { 'Content-Type': 'application/manifest+json' }).end(JSON.stringify({ ...manifest, name: 'MM Playback', short_name: 'MM Playback',
        start_url: '/scenario?device=' + family, id: '/scenario?device=' + family, scope: '/' }));
    } else if (icons.has(path)) res.writeHead(200, { 'Content-Type': 'image/png' }).end(icons.get(path));
    else if (path === '/sw.js') res.writeHead(200, { 'Content-Type': 'text/javascript' })
      .end("const files=" + JSON.stringify(appIcons) + ",lazyFiles=[],revision='mobile',enginePath='engine/';\n" + worker);
    else if (modules.has(path)) res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(modules.get(path));
    else if (path === '/receiver/movie.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
        .end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:3\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:3.000,\nsegment.ts\n#EXT-X-ENDLIST\n');
    } else if (path === '/movie.mp4' || path === '/receiver/segment.ts') {
      const segment = path === '/receiver/segment.ts', bytes = segment ? receiver : media;
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
      if (start > end) res.writeHead(416, { 'Content-Range': `bytes */${bytes.length}` }).end();
      else {
        if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
        res.writeHead(range ? 206 : 200, { 'Content-Type': segment ? 'video/mp2t' : 'video/mp4',
          'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 }).end(req.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
      }
    } else if (path === '/receipt' && req.method === 'POST') {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const receipt = JSON.parse(Buffer.concat(parts));
      receipts.set(receipt.device + (receipt.displayStandalone ? '-home' : ''), receipt);
      res.writeHead(204).end();
    } else return false;
    return true;
  }, tls);
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  return { port: server.address().port, sha256: createHash('sha256').update(media).digest('hex'),
    requests: () => Object.fromEntries(requests), receipts,
    async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
}
