import { librarySettings, signOut } from './library-controls.mjs';
import { observeStep } from './observe-step.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { createPlayerServer } from '../../apps/web/serve.mjs';

async function checkProvider() {
  const exposed = [self.indexedDB, self.caches, self.WebSocket, self.XMLHttpRequest, self.Worker, self.eval, self.Function,
    (async () => {}).constructor, (function* () {}).constructor, (async function* () {}).constructor, (() => {}).constructor,
    self.BroadcastChannel, self.navigator.storage, self.navigator.locks, self.postMessage, self.__TAURI_INTERNALS__];
  if (exposed.some(value => value !== undefined) || self.accountMarker) throw Error('Unexpected shared provider state');
  self.accountMarker = true;
  let timerBlocked = false;
  try { setTimeout('self.runtimeCode = true', 0); } catch { timerBlocked = true; }
  if (!timerBlocked) throw Error('Script timer permitted');
  const denied = await fetch(new URL('/other-account/Users/Me', self.location)).then(() => false, () => true);
  if (!denied) throw Error('Cross-account request permitted');
  const probe = new URL('/media/transport', self.location);
  for (const [method, status] of [['HEAD', 200], ['POST', 204], ['PUT', 205]]) {
    const response = await fetch(probe, { method, body: method === 'HEAD' ? undefined : 'probe 🎬' });
    if (response.status !== status || response.body !== null || await response.text() !== '') throw Error('Invalid empty response');
  }
}

for (const [engine, secure, backend] of [
  [chromium, true, 'OPFS'], [chromium, false, 'IndexedDB'], [webkit, true, 'IndexedDB'], [webkit, true, 'a persistent profile'],
]) {
  test(`${engine.name()} preserves independent library accounts in ${backend} on ${secure ? 'loopback' : 'LAN HTTP'}`, async t => {
    const host = secure ? '127.0.0.1' : 'mediamanager-lan.test';
    const accounts = {
      Alice: { id: 'a'.repeat(32), token: 'c'.repeat(32), title: 'Alice’s movie' },
      Bob: { id: 'b'.repeat(32), token: 'd'.repeat(32), title: 'Bob’s movie' },
    };
    const signIns = [], logouts = [], transfers = [], sent = [];
    let mode = 'complete';
    const downloading = Promise.withResolvers(), cancelled = Promise.withResolvers();
    let programsChecked = 0, escaped = 0, probes = 0, authRequests = 0;
    const server = await createPlayerServer();
    const servePlayer = server.listeners('request')[0];
    server.off('request', servePlayer);
    server.on('request', async (request, response) => {
      const path = new URL(request.url, 'http://localhost').pathname;
      if (path === '/other-account/Users/Me') escaped++;
      // Exercise the sandbox from inside a provider. The DevTools evaluate API
      // itself relies on eval, which is intentionally unavailable in this realm.
      if (!secure && /^\/assets\/provider-[a-f0-9]{64}\.js$/.test(path)) {
        const program = await readFile(new URL('../../apps/web/dist' + path, import.meta.url), 'utf8');
        programsChecked++;
        response.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' }).end(
          'await (' + checkProvider.toString() + ')();\n' + program);
        return;
      }
      if (!path.startsWith('/media/')) return servePlayer(request, response);
      const json = (status, data) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      if (path === '/media/transport') {
        if (request.method === 'HEAD') return response.writeHead(200, { 'Content-Length': 12345 }).end();
        const body = [];
        for await (const chunk of request) body.push(chunk);
        if (Buffer.concat(body).toString() !== 'probe 🎬') return json(400, {});
        return response.writeHead(request.method === 'POST' ? 204 : 205).end();
      }
      const auth = request.headers.authorization ?? '';
      if (path === '/media/System/Info/Public') {
        probes++;
        return json(200, { ProductName: 'MediaManager' });
      }
      if (path === '/media/Users/AuthenticateByName' && request.method === 'POST') {
        authRequests++;
        const parts = [];
        for await (const part of request) parts.push(part);
        const { Username, Pw } = JSON.parse(Buffer.concat(parts));
        const account = accounts[Username];
        if (!account || Pw !== 'library-fixture-password') return json(401, {});
        signIns.push({ name: Username, deviceId: /DeviceId="([a-f0-9]+)"/.exec(auth)?.[1] });
        return json(200, { User: { Id: account.id, Name: Username, Policy: { EnableVideoPlaybackTranscoding: true } }, AccessToken: account.token, ServerId: 'in-process-fixture' });
      }
      const account = Object.values(accounts).find(item => auth.includes(`Token="${item.token}"`));
      if (!account) return json(401, {});
      if (path === '/media/Playback/BitrateTest') {
        const size = Number(new URL(request.url, 'http://localhost').searchParams.get('Size'));
        if (request.method !== 'GET' || ![131072, 524288, 1048576, 2097152].includes(size)) return json(400, {});
        transfers.push({ account: account.id, size });
        const packet = { size, mode, closed: false, finished: false };
        sent.push(packet);
        response.once('finish', () => { packet.finished = true; });
        response.once('close', () => { packet.closed = true; });
        const headers = { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' };
        if (mode === 'short') return response.writeHead(200, headers).end(Buffer.alloc(size - 1));
        response.writeHead(200, { ...headers, 'Content-Length': size });
        if (mode === 'pending') {
          response.once('close', () => cancelled.resolve());
          response.write(Buffer.alloc(1024));
          downloading.resolve();
          return;
        }
        return response.end(Buffer.alloc(size));
      }
      if (path === `/media/Users/${account.id}/Items`) {
        return json(200, { Items: [{ Id: account.id, Type: 'Movie', Name: account.title, ProductionYear: 2020 }], TotalRecordCount: 1 });
      }
      if (path === '/media/Sessions/Logout' && request.method === 'POST') {
        logouts.push(account.id);
        return response.writeHead(204).end();
      }
      return json(404, {});
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    const origin = `http://${host}:${server.address().port}`;
    const args = secure ? [] : ['--host-resolver-rules=MAP mediamanager-lan.test 127.0.0.1', '--no-proxy-server'];
    const persistent = backend === 'a persistent profile';
    const browser = persistent ? undefined : await engine.launch({ args });
    const context = browser ? await browser.newContext({ locale: 'en-US' })
      : await engine.launchPersistentContext('', { locale: 'en-US' });
    t.after(() => (browser ?? context).close());
    async function openLibrary(page) {
      const pending = new Map(), milestones = [];
      const track = request => pending.set(request, request.resourceType());
      const settled = request => pending.delete(request);
      const committed = () => milestones.push('committed');
      const ready = () => milestones.push('domcontentloaded');
      page.on('request', track).on('requestfinished', settled).on('requestfailed', settled)
        .on('framenavigated', committed).on('domcontentloaded', ready);
      try {
        await page.goto(origin);
      } catch (error) {
        t.diagnostic(JSON.stringify({ engine: engine.name(), backend, milestones, pending: [...pending.values()] }));
        throw error;
      } finally {
        page.off('request', track).off('requestfinished', settled).off('requestfailed', settled)
          .off('framenavigated', committed).off('domcontentloaded', ready);
      }
      assert.equal(await page.evaluate(() => isSecureContext), secure);
    }
    const pages = await Promise.all([context.newPage(), context.newPage()]);
    // Keep an unfinished draft open during both concurrent sign-ins.
    const draft = persistent ? await context.newPage() : undefined;
    const forms = draft ? [...pages, draft] : pages;
    await Promise.all(forms.map(openLibrary));
    await Promise.all(forms.map(page => page.evaluate(() => {
      const state = document.body.dataset;
      document.addEventListener('submit', event => {
        if (event.target.matches('.server-login')) state.loginSubmissions = String(Number(state.loginSubmissions || 0) + 1);
      }, true);
    })));
    await Promise.all(forms.map(page => page.getByRole('button', { name: 'Media library', exact: true }).click()));
    await observeStep(t, 'concurrent sign-in', forms, async () => {
      await Promise.all(forms.map(async (page, index) => {
        await page.getByLabel('Server URL').fill(`${origin}/media`);
        await page.getByLabel('Username').fill(['Alice', 'Bob', 'Draft'][index]);
        await page.getByLabel('Password').fill('library-fixture-password');
      }));
      await Promise.all(pages.map(page => page.getByRole('button', { name: 'Sign in', exact: true }).click()));
      // Another tab can publish the first account while this tab's request is
      // still in flight. Observe both local completions and the shared result.
      await Promise.all(pages.map(async page => {
        await page.locator('.server-login.connection-form').waitFor({ state: 'detached' });
        await librarySettings(page, 2).waitFor();
      }));
      assert.equal(authRequests, 2);
      assert.ok(probes >= pages.length);
      assert.deepEqual(signIns.map(item => item.name).sort(), ['Alice', 'Bob']);
      assert.equal(new Set(signIns.map(item => item.deviceId)).size, 2);
    }, () => ({ engine: engine.name(), backend, probes, authRequests, signIns: signIns.length, programsChecked, escaped }));
    if (draft) {
      await draft.bringToFront();
      await draft.locator('[aria-description="Sources (2)"]').waitFor({ state: 'attached' });
      assert.equal(await draft.getByLabel('Username').inputValue(), 'Draft');
      assert.ok(await draft.getByLabel('Password').evaluate(field => field.matches(':focus') && !!field.value));
      await draft.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
      await draft.keyboard.press('Escape');
      await librarySettings(draft, 2).waitFor();
      await draft.close();
    }
    const chooseQuality = page => page.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name: 'Network and quality' }).click();
    const profile = 'Video on cellular or metered networks ';
    await librarySettings(pages[0]).click();
    // The test button must never be clickable while the rows above it are
    // still waiting for the real SQLite read in the library worker.
    await pages[0].evaluate(() => {
      const state = document.body.dataset;
      const observer = new MutationObserver(() => {
        const button = document.querySelector('.mm-transfer button:enabled');
        if (!button) return;
        const preferences = document.querySelector('section[aria-label="Playback quality defaults"]');
        state.preferencesReady = String(preferences?.getAttribute('aria-busy') === 'false' && !!preferences.querySelector('button'));
        observer.disconnect();
      });
      observer.observe(document.body, { childList: true, subtree: true, attributes: true });
      document.addEventListener('click', event => {
        if (event.target.closest('.mm-transfer button')) state.transferClicks = String(Number(state.transferClicks || 0) + 1);
      }, true);
    });
    await chooseQuality(pages[0]);
    if (engine === chromium && secure) {
      const page = pages[0];
      const network = page.getByRole('region', { name: 'Outbound proxy' });
      await network.getByRole('button', { name: /Use system proxy/ }).click();
      await page.getByRole('option', { name: 'Manual proxy' }).click();
      const address = network.getByLabel('HTTP or HTTPS proxy address');
      const exportButton = network.getByRole('button', { name: 'Download PAC file' });
      await address.fill('http://user:private-password@proxy.invalid');
      await exportButton.click();
      await network.getByRole('alert').waitFor();
      assert.doesNotMatch(await network.innerText(), /private-password/);
      // Exercise the file that the settings panel produces in a separate
      // browser profile, without touching the runner's system proxy.
      const seen = [];
      let pac, served = 0;
      const gateway = createServer((request, response) => {
        if (pac && request.url === '/mediamanager.pac') {
          served++;
          return response.writeHead(200, {
            'Content-Type': 'application/x-ns-proxy-autoconfig', 'Cache-Control': 'no-store',
          }).end(pac);
        }
        if (request.headers.host === 'inside.local.test:' + gateway.address().port && request.url === '/bypass') {
          return response.writeHead(200, { 'Content-Type': 'text/plain' }).end('direct connection');
        }
        if (request.headers.host !== 'proxy-fixture.invalid') return response.writeHead(404).end();
        seen.push(request.url);
        response.writeHead(200, { 'Content-Type': 'text/plain' }).end('via the configured proxy');
      });
      gateway.on('connect', (_, socket) => socket.destroy());
      await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
      try {
        await address.fill('http://127.0.0.1:' + gateway.address().port);
        await network.getByLabel(/Bypass proxy for/).fill('.local.test, 192.168.0.0/16');
        const [download] = await Promise.all([page.waitForEvent('download'), exportButton.click()]);
        assert.equal(download.suggestedFilename(), 'mediamanager.pac');
        pac = await readFile(await download.path());
        assert.doesNotMatch(pac.toString(), /private-password/);
        // Use the full browser's PAC loader. Only the bypass destination has
        // a DNS mapping. The other name is reachable exclusively by proxy.
        const routed = await chromium.launch({ channel: 'chromium', args: [
          '--proxy-pac-url=http://127.0.0.1:' + gateway.address().port + '/mediamanager.pac',
          '--host-resolver-rules=MAP inside.local.test 127.0.0.1',
        ] });
        try {
          const tab = await routed.newPage();
          await tab.goto('http://proxy-fixture.invalid/selected', { timeout: 10000 });
          assert.ok(served > 0, 'Chromium did not read the exported PAC');
          assert.equal(await tab.locator('body').innerText(), 'via the configured proxy');
          assert.ok(seen.includes('http://proxy-fixture.invalid/selected'));
          await tab.goto('http://inside.local.test:' + gateway.address().port + '/bypass', { timeout: 10000 });
          assert.equal(await tab.locator('body').innerText(), 'direct connection');
        } finally { await routed.close(); }
      } finally { gateway.closeAllConnections(); gateway.close(); }
      await network.getByRole('button', { name: /Manual proxy/ }).click();
      await page.getByRole('option', { name: 'Use system proxy' }).click();
      await exportButton.waitFor({ state: 'detached' });
    }
    const speed = pages[0].getByRole('region', { name: 'Server speed test' });
    const alice = speed.getByRole('group', { name: /Alice/ });
    const bob = speed.getByRole('group', { name: /Bob/ });
    const start = alice.getByRole('button', { name: 'Test speed' });
    await start.waitFor();
    assert.equal(await pages[0].evaluate(() => document.body.dataset.preferencesReady), 'true');
    assert.deepEqual(transfers, []);
    if (engine === chromium && secure) {
      mode = 'short';
      await start.click();
      await alice.getByRole('alert').filter({ hasText: 'Could not measure the download speed.' }).waitFor();
      mode = 'pending';
      await alice.getByRole('button', { name: 'Retry' }).click();
      const within = promise => Promise.race([promise, new Promise((_, reject) =>
        AbortSignal.timeout(10000).addEventListener('abort', () => reject(Error('Transfer did not reach its expected state'))))]);
      await within(downloading.promise);
      assert.ok(await bob.getByRole('button', { name: 'Test speed' }).isDisabled());
      await alice.getByRole('button', { name: 'Cancel' }).click();
      await within(cancelled.promise);
      assert.deepEqual(transfers.splice(0), Array.from({ length: 2 }, () => ({ account: accounts.Alice.id, size: 131072 })));
      mode = 'complete';
    }
    // HTTP 200 alone does not distinguish an interrupted worker body from
    // a completed download that failed validation. Record only sizes and
    // timings for the synthetic samples, never account IDs or request data.
    const received = [], timings = [];
    pages[0].on('requestfinished', request => {
      if (new URL(request.url()).pathname !== '/media/Playback/BitrateTest') return;
      const completion = { duration: Math.round(request.timing().responseEnd), bytes: null };
      received.push(completion);
      void request.sizes().then(sizes => { completion.bytes = sizes.responseBodySize; }, () => {});
    });
    await observeStep(t, 'account speed measurement', [pages[0]], async () => {
      await start.click();
      const result = alice.getByRole('status').filter({ hasText: /Mbps · .* MiB downloaded/ });
      try {
        await result.or(alice.getByRole('alert')).first().waitFor();
        assert.ok(await result.isVisible(), 'The server speed test failed after clicking Test speed');
      } catch (error) {
        for (const worker of pages[0].workers().filter(worker => worker.url().includes('library-worker'))) {
          timings.push(await Promise.race([
            worker.evaluate(() => performance.getEntriesByType('resource')
              .filter(entry => new URL(entry.name).pathname === '/media/Playback/BitrateTest')
              .map(entry => [Math.round(entry.duration), entry.encodedBodySize, entry.decodedBodySize])).catch(() => []),
            new Promise(resolve => setTimeout(() => resolve('unresponsive'), 1500)),
          ]));
        }
        throw error;
      }
    }, () => ({ engine: engine.name(), backend, sent, received, timings }));
    const sizes = [131072, 524288, 1048576, 2097152, 2097152];
    assert.ok(transfers.length >= 1 && transfers.length <= sizes.length);
    assert.deepEqual(transfers, sizes.slice(0, transfers.length).map(size => ({ account: accounts.Alice.id, size })));
    assert.equal(await bob.getByRole('status').innerText(), '');
    assert.ok(await bob.getByRole('button', { name: 'Test speed' }).isEnabled());
    await pages[0].getByRole('button', { name: profile + 'Source default', exact: true }).click();
    await pages[0].getByRole('option', { name: 'Medium', exact: true }).click();
    await pages[0].getByRole('button', { name: profile + 'Medium', exact: true }).waitFor();
    await Promise.all(pages.map(page => page.close()));

    const reopened = await context.newPage();
    await openLibrary(reopened);
    await librarySettings(reopened, 2).waitFor();
    await reopened.getByRole('button', { name: 'Library', exact: true }).click();
    await reopened.getByRole('button', { name: 'All movies', exact: true }).click();
    await reopened.getByText(accounts.Alice.title, { exact: true }).waitFor();
    await reopened.getByText(accounts.Bob.title, { exact: true }).waitFor();
    await librarySettings(reopened, 2).click();
    await chooseQuality(reopened);
    const restoredTest = reopened.getByRole('region', { name: 'Server speed test' }).getByRole('group', { name: /Alice/ });
    await restoredTest.getByRole('button', { name: 'Test speed' }).waitFor();
    assert.equal(await restoredTest.getByRole('status').innerText(), '');
    await reopened.getByRole('button', { name: profile + 'Medium', exact: true }).waitFor();
    assert.equal(signIns.length, 2, 'Restoring saved tokens requires no new sign-in');
    assert.deepEqual(logouts, []);
    const providers = () => reopened.workers().filter(worker => worker.url().includes('provider-worker'));
    if (engine === chromium) {
      const heaps = providers();
      assert.equal(heaps.length, 2, 'Each restored account has its own source worker');
      if (!secure) {
        assert.ok(programsChecked >= 2);
        assert.equal(escaped, 0);
      }
    }
    const stores = await reopened.evaluate(async () => {
      const root = await navigator.storage?.getDirectory?.().catch(() => undefined);
      const file = await root?.getFileHandle('library.sqlite3').catch(() => undefined);
      const idb = (await indexedDB.databases()).some(db => db.name === 'mediamanager-idb');
      const probes = [];
      if (root) for await (const name of root.keys()) if (name.startsWith('.mm-probe-')) probes.push(name);
      return { opfs: !!file && (await file.getFile()).size > 0, idb, probes };
    });
    assert.deepEqual(stores.probes, []);
    assert.notEqual(stores.opfs, stores.idb, 'The same profile must use just one library database');
    if (!persistent) assert.equal(stores.opfs, backend === 'OPFS');
    if (stores.opfs) {
      // The library worker and its temporary directory stay live. The main
      // database must be available to a second connection without notifying
      // the first worker, which may have been put to sleep by the browser.
      await reopened.waitForFunction(async () => {
        const { held, pending } = await navigator.locks.query();
        return held.some(lock => lock.name.startsWith('.ahp-')) &&
          ![...held, ...pending].some(lock => lock.name === 'ahp:/library.sqlite3');
      });
    }
    const leave = reopened.getByRole('button', { name: 'Sign out', exact: true });
    await leave.press('Enter');
    const review = reopened.getByRole('alertdialog', { name: 'Sign out of all sources?' });
    await review.getByRole('button', { name: 'Cancel' }).and(reopened.locator(':focus')).waitFor();
    assert.equal(await review.locator('li').count(), 2);
    await review.getByText('Alice', { exact: true }).waitFor();
    await review.getByText('Bob', { exact: true }).waitFor();
    await reopened.keyboard.press('Escape');
    await leave.and(reopened.locator(':focus')).waitFor();
    assert.deepEqual(logouts, []);
    await signOut(reopened);
    await reopened.getByRole('button', { name: 'Media library', exact: true }).waitFor();
    if (engine === chromium) {
      const deadline = Date.now() + 2000;
      while (providers().length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(providers().length, 0, 'Signing out retires each provider heap');
    }
    assert.deepEqual(logouts.sort(), [accounts.Alice.id, accounts.Bob.id]);
    await openLibrary(reopened);
    await reopened.getByRole('button', { name: 'Media library', exact: true }).click();
    await reopened.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
    assert.equal(await reopened.getByLabel('Password').inputValue(), '');
  });
}
