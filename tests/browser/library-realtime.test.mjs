import { librarySettings, signOut } from './library-controls.mjs';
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
    const upgrades = [], reads = [], heartbeats = [], registrations = [], details = [];
    let taskProgress = 12.5, activity = 'First device connected', match = 'Archived request';
    const library = { Name: 'Films', ItemId: '4'.repeat(32), Locations: ['/films'], RefreshStatus: 'Queued' };
    let folderReads = 0;
    let serverName = 'Household', configurationReads = 0, administrator = true, playback = true, negotiations = 0;
    let restricted = false, holdRestore, visibilityReads = 0;
    const activityReads = [];
    const installed = (hex, id, Name) => ({
      Id: hex.repeat(32), Name, Version: '1.0.0', CanUninstall: true, Status: 'Active',
      NodePackage: { id, version: '1.0.0', digest: hex.repeat(64), enabled: true,
        extensions: id === 'reader' ? ['metadata', 'libraryObserver'] : ['metadata'] },
    });
    const packages = [installed('4', 'archives', 'Archives'), installed('5', 'reader', 'Reader')];
    let packageReads = 0;
    const server = await createPlayerServer();
    const app = server.listeners('request')[0];
    server.off('request', app);
    server.on('request', async (request, response) => {
      const { pathname, searchParams } = new URL(request.url, 'http://localhost');
      if (!pathname.startsWith('/media/')) return app(request, response);
      const json = (status, data) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      const authorization = request.headers.authorization ?? '';
      if (pathname === '/media/System/Info/Public') return json(200, { ProductName: 'MediaManager' });
      if (pathname === '/media/Users/AuthenticateByName') {
        request.resume();
        deviceId = /DeviceId="([^"]+)"/.exec(authorization)?.[1];
        signIns++;
        return json(200, { User: { Id: userId, Name: 'Viewer', Policy: { IsAdministrator: true, EnableMediaPlayback: true } }, AccessToken: token, ServerId: 'realtime-fixture' });
      }
      if (!authorization.includes('Token="' + token + '"')) return json(401, {});
      if (pathname === '/media/Users/Me') {
        if (holdRestore && ++visibilityReads > 1) await holdRestore.promise;
        return json(200, {
          Id: userId, Name: 'Viewer', ServerId: 'realtime-fixture', Policy: { IsAdministrator: administrator,
            EnableMediaPlayback: playback, EnableAllFolders: !restricted, EnabledFolders: restricted ? ['radio'] : [] },
        });
      }
      if (['/media/Sessions/Capabilities/Full', '/media/emby/Sessions/Capabilities/Full'].includes(pathname) && request.method === 'POST') {
        const parts = [];
        for await (const part of request) parts.push(part);
        registrations.push(JSON.parse(Buffer.concat(parts)));
        return response.writeHead(204).end();
      }
      if (pathname.endsWith('/PlaybackInfo')) negotiations++;
      if (pathname === '/media/Users/' + userId + '/Items/' + movieId)
        return restricted ? json(404, {}) : json(200, { Id: movieId, Type: 'Movie', Name: title, RunTimeTicks: 1_200_000_000, PlayAccess: playback ? 'Full' : 'None',
          UserData: { IsFavorite: false, Played: false }, MediaSources: [{ Id: movieId, Name: 'Feature', Container: 'mp4' }] });
      if (pathname.startsWith('/media/Users/' + userId + '/Items/')) {
        details.push(pathname.split('/').at(-1));
        return json(404, {});
      }
      if (pathname === '/media/System/Configuration') {
        configurationReads++;
        return json(200, { ServerName: serverName });
      }
      if (pathname === '/media/Plugins') {
        packageReads++;
        return json(200, packages);
      }
      if (pathname === '/media/Library/VirtualFolders') {
        response.setHeader('ETag', '"scan-' + ++folderReads + '"');
        return json(200, [library]);
      }
      if (pathname === '/media/Storage/Status') return json(200, { instances: [], delivery: {
        revision: 'initial', mounts: [], streamProxy: { selected: 'disabled', profiles: [] },
      } });
      if (pathname === '/media/Backup') {
        response.setHeader('ETag', '"archives"');
        return json(200, []);
      }
      if (pathname === '/media/System/ActivityLog/Entries') {
        activityReads.push(searchParams);
        const selected = searchParams.get('Name') === 'Screen A & B';
        const name = selected ? searchParams.get('StartIndex') === '1' ? 'Previous request' : match : activity;
        return json(200, { TotalRecordCount: selected ? 2 : 1, Items: [{ Name: name, Type: 'SessionStarted' }] });
      }
      if (pathname === '/media/ScheduledTasks') return json(200, [{
        Id: '7'.repeat(32), Name: 'Scan transfer', Key: 'LocalScan', State: 'Running', CurrentProgressPercentage: taskProgress,
      }]);
      if (pathname === '/media/Users/' + userId + '/Items') {
        const search = searchParams.get('SearchTerm');
        reads.push(search);
        const items = !restricted && (!search || title.includes(search)) ? [{ Id: movieId, Type: 'Movie', Name: title, PlayAccess: playback ? 'Full' : 'None' }] : [];
        return json(200, { Items: items, TotalRecordCount: items.length });
      }
      if (pathname === '/media/Sessions/Logout') { logouts++; return response.writeHead(204).end(); }
      return json(404, {});
    });
    const sockets = new WebSocketServer({ noServer: true });
    server.on('upgrade', (request, socket, head) => {
      const { pathname, searchParams } = new URL(request.url, 'http://localhost');
      if (pathname !== '/media/socket' || searchParams.get('ApiKey') !== token || searchParams.get('deviceId') !== deviceId) {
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
      const submit = page.getByRole('search').getByRole('button', { name: 'Search', exact: true });
      await submit.click();
      await submit.waitFor();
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
    // The foreground editor is deliberately not the tab that owns the socket.
    // No API key, account details or activity payload is required on the relay.
    const monitor = await open(mode !== 'shared');
    await librarySettings(monitor).click();
    await monitor.getByRole('button', { name: 'Server administration', exact: true }).click();
    const menu = monitor.getByRole('navigation', { name: 'Administration pages' });
    if (mode === 'shared') {
      const field = monitor.getByRole('textbox', { name: 'Server name', exact: true });
      await field.fill('My draft');
      const before = configurationReads;
      serverName = 'Remote change';
      upgrades[1].send(JSON.stringify({ MessageType: 'UserUpdated', Data: { Id: userId, Name: 'Private profile' } }));
      await monitor.getByRole('alert').filter({ hasText: 'configuration changed' }).waitFor({ timeout: 8000 });
      assert.ok(configurationReads > before);
      assert.equal(await field.inputValue(), 'My draft');
      assert.deepEqual(await monitor.locator('.admin-compare bdi').allTextContents(), ['Remote change', 'My draft']);
      assert.equal(await monitor.getByText('Private profile').count(), 0);
      await monitor.getByRole('button', { name: 'Discard all changes', exact: true }).click();
      assert.equal(await field.inputValue(), 'Remote change');
    }
    await menu.getByRole('button', { name: 'Activity', exact: true }).click();
    await monitor.getByText(activity, { exact: true }).waitFor();
    await until(() => heartbeats.includes('ActivityLogEntryStart'), 'Activity did not subscribe on the shared socket');
    activity = 'Second device connected';
    upgrades[1].send(JSON.stringify({ MessageType: 'ActivityLogEntry', Data: [{ Name: 'Never use unchecked socket data' }] }));
    await monitor.getByText(activity, { exact: true }).waitFor({ timeout: 8000 });
    assert.equal(await monitor.getByText('Never use unchecked socket data').count(), 0);
    if (mode === 'shared') {
      const filters = menu.getByRole('button', { name: 'Filter activity', exact: true });
      const name = monitor.getByRole('textbox', { name: 'Event name', exact: true });
      await filters.click();
      await name.fill('Screen A & B');
      await until(() => heartbeats.includes('ActivityLogEntryStop'), 'An active input must suspend the live read');
      await monitor.getByRole('button', { name: 'Apply filters', exact: true }).click();
      await monitor.getByText(match, { exact: true }).waitFor();
      await until(() => heartbeats.filter(value => value === 'ActivityLogEntryStart').length >= 2, 'The results must resume live updates');
      match = 'Updated request';
      upgrades[1].send(JSON.stringify({ MessageType: 'ActivityLogEntry', Data: [] }));
      await monitor.getByText(match, { exact: true }).waitFor({ timeout: 8000 });
      await menu.getByRole('button', { name: 'Older activity', exact: true }).click();
      await monitor.getByText('Previous request', { exact: true }).waitFor();
      assert.equal(activityReads.at(-1).get('StartIndex'), '1');
      await menu.locator('button').first().click();
      await monitor.getByText(match, { exact: true }).waitFor();
      assert.equal(activityReads.at(-1).get('StartIndex'), '0');
      await filters.click();
      assert.equal(await name.inputValue(), 'Screen A & B');
      await monitor.getByRole('button', { name: 'Reset filters', exact: true }).click();
      await monitor.getByText(activity, { exact: true }).waitFor();
      assert.equal(activityReads.at(-1).has('Name'), false);
    }
    await menu.locator('button').first().click();
    await menu.getByRole('button', { name: 'Scheduled tasks', exact: true }).click();
    await monitor.getByText(/12\.5%/).first().waitFor();
    await until(() => heartbeats.includes('ActivityLogEntryStop') && heartbeats.includes('ScheduledTasksInfoStart'),
      'Changing pages did not update subscriptions');
    taskProgress = 75;
    upgrades[1].send(JSON.stringify({ MessageType: 'ScheduledTasksInfo', Data: [] }));
    await monitor.getByText(/75%/).first().waitFor({ timeout: 8000 });
    if (mode === 'shared') {
      const button = name => monitor.getByRole('button', { name, exact: true });
      const following = () => heartbeats.filter(type => type === 'ActivityLogEntryStart').length
        > heartbeats.filter(type => type === 'ActivityLogEntryStop').length;
      await menu.locator('button').first().click();
      await button('Media libraries').click();
      await monitor.getByText('Queued', { exact: true }).waitFor();
      await until(() => heartbeats.includes('ScheduledTasksInfoStop'), 'The library view kept the task subscription');
      Object.assign(library, { RefreshStatus: 'Active', RefreshProgress: 47.5 });
      const progress = () => upgrades[1].send(JSON.stringify({ MessageType: 'RefreshProgress',
        Data: { ItemId: library.ItemId, Progress: 99, Name: 'Private folder' } }));
      progress();
      await monitor.getByText('Active 47.5%', { exact: true }).waitFor({ timeout: 8000 });
      assert.equal(await monitor.getByText('Private folder').count(), 0);
      await button('Scan all libraries').click();
      const confirmScan = monitor.getByRole('alertdialog').filter({ hasText: 'Scan all media libraries' });
      await confirmScan.waitFor();
      const beforeScan = folderReads;
      library.RefreshStatus = 'Idle';
      delete library.RefreshProgress;
      progress();
      await sleep(350);
      assert.equal(folderReads, beforeScan);
      await confirmScan.getByRole('button', { name: 'Cancel' }).click();
      await monitor.getByText('Idle', { exact: true }).waitFor({ timeout: 8000 });
      assert.equal(folderReads, beforeScan + 1);
      assert.equal(heartbeats.some(type => type.startsWith('RefreshProgress')), false);
      await menu.locator('button').first().click();
      await button('Server plugins').click();
      await button('Manage installed versions').click();
      await button('Reader 1.0.0').click();
      await until(following, 'The package list did not subscribe');
      packages.unshift(installed('3', 'art', 'Art'));
      upgrades[1].send(JSON.stringify({ MessageType: 'PackageInstallationCompleted', Data: { Name: 'Private manifest' } }));
      await button('Art 1.0.0').waitFor({ timeout: 8000 });
      assert.equal(await monitor.getByText('Private manifest').count(), 0);
      // The selected version follows its identity across the insertion.
      await button('Disable').click();
      const confirmation = monitor.getByRole('alertdialog').filter({ hasText: 'Reader 1.0.0' });
      await confirmation.waitFor();
      assert.match(await confirmation.innerText(), /Library changes/);
      await until(() => !following(), 'Confirmation did not suspend the package subscription');
      packages.shift();
      const before = packageReads;
      upgrades[1].send(JSON.stringify({ MessageType: 'PackageUninstalled', Data: { Name: 'Reader' } }));
      upgrades[1].send(JSON.stringify({ MessageType: 'UserPolicyUpdated', Data: {} }));
      await sleep(350);
      assert.equal(packageReads, before);
      assert.equal(await confirmation.isVisible(), true);
      await confirmation.getByRole('button', { name: 'Cancel' }).click();
      await button('Art 1.0.0').waitFor({ state: 'detached', timeout: 8000 });
      assert.equal(packageReads, before + 1);
      assert.equal(await button('Reader 1.0.0').isVisible(), true);
      // The socket payload deliberately contradicts the authenticated API.
      // Revocation closes the editor. A subsequent grant restores the entry
      // without changing the saved account or opening another socket.
      administrator = false;
      upgrades[1].send(JSON.stringify({ MessageType: 'UserUpdated', Data: { Policy: { IsAdministrator: true } } }));
      await menu.waitFor({ state: 'detached', timeout: 8000 });
      assert.equal(await button('Server administration').count(), 0);
      administrator = true;
      upgrades[1].send(JSON.stringify({ MessageType: 'UserPolicyUpdated', Data: { Policy: { IsAdministrator: false } } }));
      await button('Server administration').click({ timeout: 8000 });
      await menu.waitFor();
      assert.equal(signIns, 1);
    }
    assert.equal(upgrades.length, 2);
    await monitor.getByRole('button', { name: 'Back to library', exact: true }).click();
    await until(() => heartbeats.includes('ScheduledTasksInfoStop'), 'Leaving administration kept the task subscription');
    await monitor.close();
    await first.close();
    await second.bringToFront();
    await until(() => upgrades.length === (mode === 'shared' ? 2 : 3) && sockets.clients.size === 1, 'The second tab lost its connection');
    title = 'Final movie';
    [...sockets.clients][0].send(JSON.stringify({ MessageType: 'UserDataChanged' }));
    await second.getByText(title, { exact: true }).waitFor();
    // The remaining reader owns the connection. Ask a separate tab to
    // receive. A mixed pair must transfer ownership without exposing frames.
    await second.evaluate(() => {
      window.relay = new BroadcastChannel('mediamanager.library.realtime-events');
      window.relayEvents = [];
      window.relay.onmessage = event => window.relayEvents.push(event.data);
    });
    const receiver = await open(mode === 'locked' || mode === 'lan-fallback');
    await receiver.bringToFront();
    await librarySettings(receiver).click();
    await receiver.getByRole('button', { name: 'Receive on this device', exact: true }).click();
    await receiver.getByText('On the same account, choose Play on another device.').waitFor();
    assert.deepEqual(registrations.map(row => row.SupportsMediaControl), [true]);
    assert.deepEqual(registrations[0].PlayableMediaTypes, ['Video', 'Audio']);
    const privateId = '8'.repeat(32);
    const play = { MessageType: 'Play', ServerId: 'realtime-fixture', Data: {
      PlayCommand: 'PlayNow', ControllingUserId: userId, ItemIds: [privateId],
    } };
    const socket = [...sockets.clients][0];
    assert.equal(sockets.clients.size, 1);
    await second.evaluate(message => {
      for (const id of new Set(window.relayEvents.flatMap(row => [row.slotId, ...(row.receivers ?? [])]).filter(Boolean))) {
        window.relay.postMessage({ type: 'receiver', slotId: id, signal: { event: 'command', message } });
      }
    }, { ...play, Data: { ...play.Data, ItemIds: ['2'.repeat(32)] } });
    socket.send(JSON.stringify({ ...play, Data: { ...play.Data, ControllingUserId: '5'.repeat(32) } }));
    socket.send(JSON.stringify({ ...play, ServerId: 'other-server' }));
    socket.send(JSON.stringify(play));
    await receiver.getByText('Could not play the requested item.').waitFor();
    assert.deepEqual(details, [privateId]);
    assert.equal(await second.evaluate(id => JSON.stringify(window.relayEvents).includes(id), privateId), false);
    socket.terminate();
    await until(() => registrations.filter(row => row.SupportsMediaControl).length === 2, 'The receiver did not recover its session');
    await receiver.getByText('On the same account, choose Play on another device.').waitFor();
    await receiver.getByRole('button', { name: 'Stop receiving', exact: true }).click();
    await until(() => !registrations.at(-1)?.SupportsMediaControl, 'The receiver was left registered');
    assert.deepEqual(registrations.at(-1).PlayableMediaTypes, []);
    await receiver.close();
    await second.bringToFront();
    await until(() => sockets.clients.size === 1, 'Closing a receiver must leave the other reader connected');
    if (mode === 'shared' || mode === 'lan-fallback') {
      await second.getByText(title, { exact: true }).click();
      const sheet = second.locator('.detail-sheet');
      const playMovie = sheet.getByRole('button', { name: 'Start playback', exact: true });
      await playMovie.waitFor();
      const change = value => {
        playback = value;
        [...sockets.clients][0].send(JSON.stringify({ MessageType: 'UserUpdated', Data: { Policy: { EnableMediaPlayback: !value } } }));
      };
      change(false);
      await sheet.getByText('This account does not have access.', { exact: true }).waitFor();
      assert.equal(await playMovie.count(), 0);
      assert.equal(await sheet.getByRole('button', { name: 'Play on another device' }).count(), 0);
      assert.ok(await sheet.getByRole('button', { name: 'Favorite', exact: true }).isEnabled());
      await sheet.locator('.detail-back').click();
      await sheet.waitFor({ state: 'detached' });
      await second.getByText(title, { exact: true }).click();
      await sheet.getByText('This account does not have access.', { exact: true }).waitFor();
      assert.equal(await playMovie.count(), 0);
      change(true);
      await playMovie.waitFor();
      await sheet.getByRole('button', { name: 'Play on another device' }).waitFor();
      assert.equal(negotiations, 0);
      assert.equal(signIns, 1);
      const current = [...sockets.clients][0];
      const review = () => current.send(JSON.stringify({ MessageType: 'UserUpdated', Data: { Policy: { EnableAllFolders: restricted } } }));
      // The title and the retained wall must disappear while the replacement
      // session is still blocked. Re-granting the library keeps the search.
      const previousReads = reads.length;
      restricted = true;
      holdRestore = Promise.withResolvers();
      try {
        review();
        await sheet.waitFor({ state: 'detached', timeout: 3500 });
        await second.getByText(title, { exact: true }).waitFor({ state: 'detached', timeout: 3500 });
        await until(() => visibilityReads >= 2, 'The replacement session was not being restored');
      } finally { holdRestore.resolve(); }
      await until(() => reads.slice(previousReads).includes('movie'), 'Missing filtered refresh after withdrawal');
      assert.equal(await second.getByText(title, { exact: true }).count(), 0);
      restricted = false;
      review();
      await second.getByText(title, { exact: true }).waitFor();
      assert.equal(await second.getByLabel('Search movies').inputValue(), 'movie');
      assert.equal(signIns, 1);
      assert.equal(negotiations, 0);
    }
    await librarySettings(second).click();
    await signOut(second);
    await until(() => logouts === 1 && sockets.clients.size === 0, 'Signing out must close the socket');
    assert.equal(peak, 1, 'A saved connection slot never has overlapping WebSockets');
  });
}
