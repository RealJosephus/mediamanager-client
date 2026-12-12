import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import vm from 'node:vm';
import { providerAccess } from '../../packages/host-core/src/source-runtime.ts';
import { commentPort } from '../../apps/tv/danmaku-port.ts';
import { commentServices } from '../../apps/tv/danmaku-services.ts';
import { createMemoryBackend, createScopedStorage } from '../../packages/plugin-sdk/src/index.ts';

// Accept either the source of the isolated release image or its HBC and a linked native host.
let [, , program, nativeHost] = process.argv;
if (!program) {
  const require = createRequire(import.meta.url);
  const catalog = require('../../apps/tv/.expo/library-assets.js');
  const { id } = require('../../packages/plugins/danmaku-dandanplay/manifest.json');
  const image = catalog.danmaku.find(p => p.manifest.id === id).bytecode();
  const root = new URL('../../apps/tv/.expo/danmaku/', import.meta.url);
  for (const file of await readdir(root)) {
    if (file.endsWith('.hbc') && (await readFile(new URL(file, root))).toString('base64') === image) {
      program = new URL(file.replace(/\.hbc$/, '.js'), root);
      break;
    }
  }
  assert.ok(program, 'Missing the compiled release provider');
}
let runtime;
if (nativeHost) {
  const child = spawn(nativeHost, [program], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  runtime = {
    async exchange(message) {
      child.stdin.write(message + '\n');
      const line = await lines.next();
      assert.equal(line.done, false, 'The isolated Hermes runtime stopped');
      return line.value;
    },
    release() { child.stdin.end(); },
  };
} else {
  const context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext(await readFile(program, 'utf8'), context);
  assert.equal(vm.runInContext('typeof require + typeof process + typeof nativeModuleProxy', context), 'undefined'.repeat(3));
  runtime = {
    async exchange(message) { context.tvReceive(message); await new Promise(resolve => setImmediate(resolve)); return context.tvDrain(); },
    release() {},
  };
}
const backend = createMemoryBackend(), storage = createScopedStorage(backend, 'danmaku-test', 'account-a');
const calls = [];
const fp = { title: 'Star archive', prefixMd5: 'a'.repeat(32), fileSizeBytes: 27000000, durationSeconds: 120 };
const values = { service: 'official', appId: 'approved-app', appSecret: 'fixture-secret' };
const manifest = JSON.parse(await readFile(new URL('../../packages/plugins/danmaku-dandanplay/manifest.json', import.meta.url)));
const { authorize } = providerAccess(manifest, values);
const { dispose, service } = commentServices(storage, async (url, init) => {
  const path = new URL(url).pathname;
  const headers = new Headers(init.headers);
  assert.equal(init.redirect, 'manual');
  assert.equal(init.credentials, 'omit');
  calls.push(path);
  if (path === '/download/7') {
    assert.equal(url, 'https://delivery.example/download/7');
    assert.deepEqual([...headers.keys()].filter(name => name !== 'accept'), []);
    const bytes = new TextEncoder().encode(JSON.stringify({ comments: [{ p: '3,1,16711680,viewer', m: '夜空 🌙' }] }));
    const split = bytes.indexOf(0xf0) + 2;
    return new Response(new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, split)); c.enqueue(bytes.slice(split)); c.close(); } }));
  }
  assert.equal(headers.get('X-Signature'), createHash('sha256').update(values.appId + headers.get('X-Timestamp') + path + values.appSecret).digest('base64'));
  if (path.endsWith('/match')) {
    const body = JSON.parse(init.body);
    assert.equal(body.fileHash, fp.prefixMd5);
    assert.equal(body.matchMode, 'hashAndFileName');
    return Response.json({ isMatched: false, matches: [] });
  }
  if (path.endsWith('/search/episodes')) return Response.json({ animes: [{ animeTitle: fp.title, episodes: [{ episodeTitle: 'Episode 1', episodeId: 7 }] }] });
  assert.equal(path, '/api/v2/comment/7');
  return new Response(null, { status: 302, headers: { location: 'https://delivery.example/download/7' } });
}, async data => crypto.subtle.digest('SHA-256', data), authorize, true);
const port = commentPort(runtime, service, dispose);
try {
  await port.call('initialize', { appVersion: '1', deviceId: 'test', locale: 'en-US' });
  const { exact, matches } = await port.call('find', fp, values, 'match');
  assert.equal(exact, false);
  assert.equal(matches[0].id, '7');
  await port.call('load', fp, values, matches[0], []);
  const scroll = (await port.call('window', 3))[0];
  assert.deepEqual([scroll.text, scroll.start, scroll.moving, scroll.color], ['夜空 🌙', 3, true, '#ff0000']);
  await port.call('load', fp, values, matches[0], []);
  assert.equal(calls.length, 4, 'A repeated lookup used the scoped reply cache');
  assert.ok((await storage.listKeys()).length >= 3);
  assert.deepEqual(await createScopedStorage(backend, 'danmaku-test', 'account-b').listKeys(), []);

  const xml = '<i><d p="1,5,25,255,0,0,user" source="TV">Fixed &amp; blue</d>' +
    '<d p="40,4,25,65280,0,0,user">Lower</d></i>';
  assert.equal(await port.call('load', { ...fp, sidecarXmlText: xml }, {}, null, []), 2);
  const [bottom] = await port.call('window', 39);
  assert.deepEqual([bottom.text, bottom.moving, bottom.lane], ['Lower', false, 9]);
  const [top] = await port.call('window', 0);
  assert.deepEqual([top.text, top.end, top.lane], ['Fixed & blue', 5, 0]);
  assert.equal(await port.call('filter', [{ kind: 'source', pattern: 'tv', id: '1', enabled: true }]), 1);
  assert.deepEqual(await port.call('window', 0), []);
  assert.equal(await port.call('filter', []), 2);
  assert.equal(calls.length, 4, 'XML, filtering and seeks perform no HTTP');
  await assert.rejects(port.call('load', { ...fp, sidecarXmlText: '<!DOCTYPE i><i/>' }, {}, null, []), /xml/);
  assert.equal((await port.call('window', 0))[0].text, top.text, 'A failed replacement preserves the previous timeline');
  console.log('Verified signed match, search fallback, split UTF-8 reply, account cache, XML, filters and bidirectional seek.');
} finally { port.close(); }
