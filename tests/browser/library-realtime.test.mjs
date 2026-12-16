import { librarySettings } from './library-controls.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { createPlayerServer } from '../../apps/web/serve.mjs';

async function until(predicate, description) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(50);
  }
  assert.fail(description);
}

for (const mode of ['shared', 'locked', 'mixed', 'lan-fallback', 'lan-mixed']) {
  test(`reuses the authenticated socket and refreshes the current view across ${mode} tabs`, { timeout: 50000 }, async t => {
    const userId = 'a'.repeat(32), movieId = 'b'.repeat(32), token = 'c'.repeat(32);
    let title = 'Initial movie', deviceId, signIns = 0, logouts = 0, peak = 0;
    const upgrades = [], reads = [], heartbeats = [];
    const server = await createPlayerServer();
    const app = server.listeners('request')[0];
    server.off('request', app);
    server.on('request', (request, response) => {
      const { pathname, searchParams } = new URL(request.url, 'http://localhost');
      if (!pathname.startsWith('/media/')) return app(request, response);
      const json = (status, data) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      const authorization = request.headers.authorization ?? '';
      if (pathname === '/media/System/Info/Public') return json(200, { ProductName: 'MediaManager' });
      if (pathname === '/media/Users/AuthenticateByName') {
        request.resume();
        deviceId = /DeviceId="([^"]+)"/.exec(authorization)?.[1];
        signIns++;
        return json(200, { User: { Id: userId, Name: 'Viewer' }, AccessToken: token, ServerId: 'realtime-fixture' });
      }
      if (!authorization.includes('Token="' + token + '"')) return json(401, {});
      if (pathname === '/media/Users/' + userId + '/Items') {
        const search = searchParams.get('SearchTerm');
        reads.push(search);
        const items = !search || title.includes(search) ? [{ Id: movieId, Type: 'Movie', Name: title }] : [];
        return json(200, { Items: items, TotalRecordCount: items.length });
      }
      if (pathname === '/media/Sessions/Logout') { logouts++; return response.writeHead(204).end(); }
      return json(404, {});
    });
    const sockets = new WebSocketServer({ noServer: true });
    server.on('upgrade', (request, socket, head) => {
      const { pathname, searchParams } = new URL(request.url, 'http://localhost');
      if (pathname !== '/media/socket' || searchParams.get('api_key') !== token || searchParams.get('deviceId') !== deviceId) {
        socket.destroy();
        return;
      }
      sockets.handleUpgrade(request, socket, head, client => {
        upgrades.push(client);
        peak = Math.max(peak, sockets.clients.size);
        client.on('message', data => heartbeats.push(JSON.parse(data.toString()).MessageType));
        client.send(JSON.stringify({ MessageType: 'ForceKeepAlive', Data: 5 }));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    let browser;
    t.after(async () => {
      await browser?.close();
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    });
    const lan = mode.startsWith('lan-');
    browser = await chromium.launch({ args: lan ? ['--host-resolver-rules=MAP mediamanager-lan.test 127.0.0.1', '--no-proxy-server'] : [] });
    const context = await browser.newContext({ locale: 'en-US' });
    const origin = (lan ? 'http://mediamanager-lan.test:' : 'http://127.0.0.1:') + server.address().port;

    async function open(forceFallback) {
      const page = await context.newPage();
      if (forceFallback) await page.addInitScript(() => { window.SharedWorker = undefined; });
      await page.goto(origin);
      if (lan) assert.equal(await page.evaluate(() => !isSecureContext && !navigator.locks), true);
      return page;
    }

    const first = await open(mode === 'locked' || mode === 'lan-fallback');
    await first.getByRole('button', { name: 'Media library', exact: true }).click();
    await first.getByLabel('Server URL').fill(origin + '/media');
    await first.getByLabel('Username').fill('Viewer');
    await first.getByRole('button', { name: 'Sign in', exact: true }).click();
    await first.getByRole('button', { name: 'Library', exact: true }).click();
    await first.getByRole('button', { name: 'All movies', exact: true }).click();
    await first.getByText(title, { exact: true }).waitFor();
    await until(() => upgrades.length === 1 && heartbeats.includes('KeepAlive'), 'The socket did not answer KeepAlive');
    const second = await open(mode !== 'shared');
    await second.getByRole('button', { name: 'Library', exact: true }).click();
    await second.getByRole('button', { name: 'All movies', exact: true }).click();
    await second.getByText(title, { exact: true }).waitFor();
    for (const page of [first, second]) {
      await page.bringToFront();
      await page.getByLabel('Search movies').fill('movie');
      await page.getByRole('button', { name: 'Search', exact: true }).click();
      await page.getByRole('button', { name: 'Search', exact: true }).waitFor();
    }
    await until(() => reads.filter(search => search === 'movie').length >= 2, 'The views did not run their filtered queries');
    assert.equal(upgrades.length, 1);
    assert.equal(signIns, 1);
    const before = reads.length;
    title = 'Updated movie';
    upgrades[0].send(JSON.stringify({ MessageType: 'LibraryChanged' }));
    for (const page of [first, second]) {
      await page.bringToFront();
      await page.getByText(title, { exact: true }).waitFor();
    }
    assert.ok(reads.slice(before).every(search => search === 'movie'), 'Realtime invalidation must keep the active query');

    title = 'Movie after a lost notification movie';
    upgrades[0].terminate();
    for (const page of [first, second]) {
      await page.bringToFront();
      await page.getByText(title, { exact: true }).waitFor();
    }
    assert.equal(upgrades.length, 2, 'One socket reconnected so both views reread their current window');
    await first.close();
    await second.bringToFront();
    await until(() => upgrades.length === (mode === 'shared' ? 2 : 3) && sockets.clients.size === 1, 'The second tab lost its connection');
    title = 'Final movie';
    [...sockets.clients][0].send(JSON.stringify({ MessageType: 'UserDataChanged' }));
    await second.getByText(title, { exact: true }).waitFor();
    await librarySettings(second).click();
    await second.getByRole('button', { name: 'Sign out', exact: true }).click();
    await until(() => logouts === 1 && sockets.clients.size === 0, 'Signing out must close the socket');
    assert.equal(peak, 1, 'A saved connection slot never has overlapping WebSockets');
  });
}
