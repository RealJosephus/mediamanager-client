import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { readerFixture } from './fixture.mjs';

// Exercises the exact packaged Android TV assets and native message contract.
// The device test additionally exercises WebViewClient, focus, SQLite and the D-pad.
test('TV reader assets render real EPUB, ZIP, RAR, 7z, TAR and password-protected PDF pages', async t => {
  const root = process.env.TV_READER_ASSETS ?? '.test-output/reader-check/android';
  const records = [], serve = await readerFixture('.test-input/tv-books', 'reader', 'file-token');
  let id, rangeFault;
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/book') {
      assert.equal(req.headers.range, undefined, 'WebView must not seek within the already ranged native response');
      const range = req.headers['x-reader-range'];
      if (range) req.headers.range = range;
      const bridge = {
        setHeader(name, value) { res.setHeader('X-Reader-' + name, value); },
        writeHead(status, headers) {
          res.setHeader('X-Reader-Status', String(status));
          for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
          if (rangeFault === 'missing') res.removeHeader('X-Reader-Content-Range');
          if (rangeFault === 'length') this.setHeader('Content-Length', '7');
          if (rangeFault === 'multipart') this.setHeader('Content-Type', 'multipart/byteranges; boundary=broken');
          if (rangeFault === 'login') this.setHeader('Content-Type', 'text/html; charset=utf-8');
          if (rangeFault === 'multiple-types') this.setHeader('Content-Type', 'application/epub+zip, application/octet-stream');
          if (rangeFault === 'multiple-tags') this.setHeader('ETag', '"first", "second"');
          if (rangeFault === 'invalid-date') this.setHeader('Last-Modified', '2024-01-01');
          if (rangeFault === 'unexpected') this.setHeader('Content-Range', 'bytes 0-225/400');
          if (rangeFault === 'partial') this.setHeader('Status', '206');
          if (rangeFault === 'version' && range !== 'bytes=0-0') this.setHeader('ETag', '"new-edition"');
          // A stream offset relative to the WebView body must never become an archive offset.
          res.setHeader('Content-Range', 'bytes 0-0/1');
          return res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        },
      };
      serve({ req, res: bridge, path: 'Items/' + id + '/File', query: new URLSearchParams({ ApiKey: 'file-token' }), record: row => records.push(row) });
      return;
    }
    try {
      const body = await readFile(join(root, pathname));
      const type = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.wasm': 'application/wasm' };
      res.writeHead(200, { 'Content-Type': type[extname(pathname)] ?? 'application/octet-stream' }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const browser = await chromium.launch(); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 900, height: 480 } });
  page.on('pageerror', e => t.diagnostic(e.message));
  page.on('console', message => { if (message.type() === 'error') t.diagnostic(message.text()); });
  await page.addInitScript(() => { window.messages = []; window.BookEvents = { send: json => window.messages.push(JSON.parse(json)) }; });
  async function message(action) {
    await page.evaluate(() => { window.messages.length = 0; });
    await action();
    const event = await (await page.waitForFunction(() => window.messages.find(message => ['page', 'password', 'error'].includes(message.kind)), null, { timeout: 8000 })).jsonValue();
    assert.notEqual(event.kind, 'error');
    return event;
  }
  async function color(expected) {
    const shot = PNG.sync.read(await page.screenshot());
    const offset = (shot.width * Math.floor(shot.height / 2) + Math.floor(shot.width / 2)) * 4;
    const rgb = [...shot.data.subarray(offset, offset + 3)];
    assert.ok(expected.every((c, i) => Math.abs(c - rgb[i]) <= 5), JSON.stringify({ expected, rgb }));
  }
  for (const [index, format] of ['epub', 'cbz', 'cbr', 'cb7', 'cbt', 'pdf', 'pdf'].entries()) {
    id = (16 + index).toString(16).repeat(16);
    async function open(position) {
      await page.goto('http://127.0.0.1:' + server.address().port + '/index.html');
      let event = await message(() => page.evaluate(([f, p]) => window.tvBook.start(f, p, JSON.stringify({ paper: 'light', paired: false })), [format, position]));
      if (index === 6) {
        assert.deepEqual(event, { kind: 'password', wrong: false });
        assert.deepEqual(await message(() => page.evaluate(() => window.tvBook.unlock('wrong'))), { kind: 'password', wrong: true });
        event = await message(() => page.evaluate(() => window.tvBook.unlock('reader-fixture')));
      }
      return event;
    }
    const first = await open(0);
    if (index === 0) assert.match(first.excerpt, /The first chapter/);
    else {
      assert.deepEqual(first.location, { page: 0, count: 2 });
      if (index === 5) assert.equal(first.excerpt, 'The first PDF page');
      if (index !== 6) await color(index === 5 ? [0, 255, 0] : [16, 240, 16]);
    }
    if (format === 'epub' || format === 'pdf') {
      for (const [theme, background] of [['sepia', 'rgb(246, 244, 238)'], ['dark', 'rgb(10, 10, 10)'], ['light', 'rgb(255, 255, 255)']]) {
        const cjk = theme === 'sepia' ? 'ko-KR' : theme === 'dark' ? 'zh-HK' : 'zh-CN';
        const painted = await message(() => page.evaluate(options => window.tvBook.configure(JSON.stringify(options)), { paper: theme, paired: false, cjk }));
        assert.deepEqual(painted, first);
        assert.equal(await page.locator('main').evaluate(el => getComputedStyle(el).backgroundColor), background);
        if (index === 0) {
          const chapter = page.frames().find(frame => frame.url().startsWith('blob:'));
          assert.equal(await chapter.locator('body').evaluate(el => getComputedStyle(el).backgroundColor), background);
          const family = await chapter.locator('body').evaluate(el => getComputedStyle(el).fontFamily);
          assert.ok(family.includes('Noto Serif CJK ' + ({ 'ko-KR': 'KR', 'zh-HK': 'HK', 'zh-CN': 'SC' })[cjk]));
          assert.match(await chapter.locator('span[lang="ja"]').evaluate(el => getComputedStyle(el).fontFamily), /CJK JP/);
        }
      }
      if (index === 5) await color([0, 255, 0]);
    }
    if (format === 'cbz') {
      const pair = await message(() => page.evaluate(() =>
        window.tvBook.configure(JSON.stringify({ paper: 'light', paired: true, direction: 'rtl' }))));
      assert.deepEqual(pair.location, first.location);
      assert.equal(await page.locator('main img').count(), 2);
      const positions = await page.locator('main img').evaluateAll(elements => elements.map(image => image.getBoundingClientRect().left));
      assert.ok(positions[0] > positions[1], 'The first leaf is on the right');
      await message(() => page.evaluate(() => window.tvBook.configure(JSON.stringify({ paper: 'light', paired: false }))));
      const selected = await message(() => page.evaluate(() => window.tvBook.go(JSON.stringify({ kind: 'chapter', value: 1 }))));
      assert.equal(selected.location.page, 1);
      assert.deepEqual(await message(() => page.evaluate(() => window.tvBook.turn(-1))), first);
    }
    const second = await message(() => page.evaluate(() => window.tvBook.turn(1)));
    if (index === 0) {
      assert.match(second.excerpt, /The second chapter/);
      let last = second, spreads = 1;
      while (last.location.next) {
        assert.ok(++spreads <= 80, 'Each turn must advance through the chapter');
        const next = await message(() => page.evaluate(() => window.tvBook.turn(1)));
        assert.ok(next.location.fraction > last.location.fraction);
        last = next;
      }
      assert.ok(spreads > 2);
      assert.match(last.excerpt, /Passage/);
      assert.deepEqual(await open(Math.round(last.location.fraction * 10000000) / 10000000), last);
    }
    else {
      assert.deepEqual(second.location, { page: 1, count: 2 });
      if (index === 5) assert.equal(second.excerpt, 'The second PDF page');
      if (index === 6) assert.match(await page.locator('.reader-text-layer').innerText(), /second protected page/i);
      else await color(index === 5 ? [255, 0, 0] : [240, 16, 16]);
    }
    const resumed = await open(second.location.fraction ?? second.location.page);
    assert.deepEqual(resumed, second);
    const previous = await message(() => page.evaluate(() => window.tvBook.turn(-1)));
    assert.deepEqual(previous, first);
  }
  for (const title of ['EPUB chapters', 'ZIP comic']) {
    const reads = records.filter(r => r.title === title);
    assert.ok(reads.length && reads.every(r => r.range && r.end - r.start + 1 < r.size));
  }
  id = '10'.repeat(16);
  for (rangeFault of ['missing', 'length', 'version', 'multipart', 'login', 'multiple-types', 'multiple-tags', 'invalid-date']) {
    const before = records.length;
    await page.goto('http://127.0.0.1:' + server.address().port + '/index.html');
    await page.evaluate(() => window.tvBook.start('epub', 0, JSON.stringify({ paper: 'light', paired: false })));
    const failure = await (await page.waitForFunction(() => window.messages.find(message => message.kind === 'error'))).jsonValue();
    assert.equal(failure.stage, rangeFault === 'version' ? 'version' : 'range');
    assert.equal(await page.evaluate(() => window.messages.some(message => message.kind === 'page')), false);
    assert.equal(records.length - before, rangeFault === 'version' ? 2 : 1);
  }
  id = '12'.repeat(16);
  for (rangeFault of ['length', 'unexpected', 'multipart', 'partial', 'login']) {
    const before = records.length;
    await page.goto('http://127.0.0.1:' + server.address().port + '/index.html');
    await page.evaluate(() => window.tvBook.start('cbr', 0, JSON.stringify({ paper: 'light', paired: false })));
    const failure = await (await page.waitForFunction(() => window.messages.find(message => message.kind === 'error'))).jsonValue();
    assert.equal(failure.stage, rangeFault === 'partial' ? 'transport' : 'range');
    assert.equal(await page.evaluate(() => window.messages.some(message => message.kind === 'page')), false);
    assert.equal(records.length - before, 1);
    assert.equal(records.at(-1).range, false);
  }
});
