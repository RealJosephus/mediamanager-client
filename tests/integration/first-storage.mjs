import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setupScreen } from './setup-screens.mjs';

async function clip(root, name, color) {
  const file = join(root, name);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=' + color + ':size=320x180:rate=5',
    '-t', '12', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '5', file]);
  return readFile(file);
}

export async function verifyFirstStorage({ page, steps, button, field, writes, administrator, password, dav, container, base, restart }) {
  const { movies, movieTarget } = container;
  const local = 'Mountain (2025).webm', network = 'Ocean (2026).webm';
  const diskBytes = await clip(movies, local, 'orange');
  const networkBytes = await clip(dav.media, network, 'blue');
  const rejected = randomUUID();
  const secrets = [rejected, dav.password, dav.authorization];
  const privateValuesAbsent = value => secrets.every(secret => !JSON.stringify(value).includes(secret));
  const read = async (path, token = administrator.AccessToken) => {
    const response = await fetch(base + path, { headers: { Authorization: 'MediaBrowser Token="' + token + '"' } });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.ok(privateValuesAbsent(result));
    return result;
  };
  const settings = '/Storage/Management';
  const original = await read(settings);
  const submit = button('Check access and connect read-only');
  await button('Local folder').click();
  await field('Server folder').fill(movies);
  await submit.click();
  await steps.getByText(/Folder not found.*inside the container/).waitFor();
  assert.doesNotMatch(await steps.innerText(), /Use the path on the server/);
  assert.equal(await field('Server folder').inputValue(), movies);
  assert.equal((await read(settings)).revision, original.revision);
  await setupScreen(page, 'container-host-folder-rejected');
  await field('Server folder').fill(movieTarget);
  // An independent request commits exactly the reviewed mount before the
  // browser's stale revision arrives. Identical settings cannot undo a 409.
  await page.route(url => url.pathname === settings, async route => {
    assert.equal(route.request().method(), 'POST');
    const saved = await fetch(base + settings, { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: 'MediaBrowser Token="' + administrator.AccessToken + '"',
    }, body: route.request().postData() });
    assert.equal(saved.status, 200);
    await saved.body.cancel();
    await route.continue();
  }, { times: 1 });
  const conflict = page.waitForResponse(response => response.request().method() === 'POST' &&
    new URL(response.url()).pathname === settings);
  await submit.click();
  assert.equal((await conflict).status(), 409);
  await steps.getByText(/This connection has changed/).waitFor();
  assert.equal(await button('Use this folder').count(), 0);
  await setupScreen(page, 'container-folder-conflict');
  await button('Browse server folders').click();
  await button(movieTarget).click();
  await button('Use this folder').waitFor();
  const mounted = await read(settings);
  assert.notEqual(mounted.revision, original.revision);
  assert.deepEqual(mounted.mounts.filter(row => row.purpose === 'library').map(row => row.identityRoot), [movieTarget]);
  await button('Back to libraries').click();
  await button('Connect a folder').click();
  await button('WebDAV').click();
  await steps.getByText(/Allow the server to list this folder/).waitFor();
  assert.doesNotMatch(await steps.innerText(), /inside the container/);
  await field('Server URL').fill(dav.baseUrl);
  await field('Username').fill(dav.username);
  await field('Password').fill(rejected);
  await submit.click();
  await steps.getByText(/Storage sign-in failed/).waitFor();
  assert.doesNotMatch(await steps.innerText(), /inside the container/);
  assert.equal(await field('Server URL').inputValue(), dav.baseUrl);
  assert.equal(await field('Username').inputValue(), dav.username);
  assert.equal((await field('Password').inputValue()).length, 0);
  assert.equal((await read(settings)).revision, mounted.revision);
  assert.equal((await read('/Library/VirtualFolders')).length, 0);
  assert.ok(privateValuesAbsent(await page.context().storageState({ indexedDB: true })));
  await setupScreen(page, 'webdav-access-rejected');

  await field('Password').fill(dav.password);
  await submit.click();
  await button('Use this folder').click();
  const saved = await read(settings);
  const web = saved.instances.find(row => row.type === 'webdav');
  assert.ok(web?.available && web.assigned.includes('password'));
  const remote = saved.mounts.find(row => row.instanceId === web.id && row.purpose === 'library')?.identityRoot;
  assert.ok(remote && remote !== movieTarget);
  assert.equal(await field('Media folder').inputValue(), remote);
  await field('Library name').fill('Two roots');
  await field('Add folder').fill(movieTarget);
  await button('Add library').click();
  await button('Save changes').click();
  const complete = steps.getByRole('heading', { name: 'Server setup complete' });
  const ready = steps.getByText(/Two roots · Scan complete · Media found · 2\s*$/);
  await complete.waitFor();
  // This is a manual refresh screen. Keep using the remote action during
  // the former 30 half-second intervals and final 12s locator wait.
  const deadline = Date.now() + 27000;
  while (!await ready.isVisible() && Date.now() < deadline) {
    await page.waitForTimeout(500);
    if (await ready.isVisible()) break;
    const [checked] = await Promise.all([
      page.waitForResponse(item => new URL(item.url()).pathname === '/ScheduledTasks' && item.request().method() === 'GET'),
      button('Check scan status').click(),
    ]);
    assert.ok(checked.ok(), 'Scan status returned ' + checked.status());
    await steps.locator('form[aria-busy="false"]').waitFor();
  }
  if (!await ready.isVisible()) {
    await setupScreen(page, 'webdav-scan-status');
    const task = (await read('/ScheduledTasks')).find(row => row.Key === 'RefreshLibrary');
    const library = (await read('/Library/VirtualFolders')).find(row => row.Name === 'Two roots');
    const { TotalRecordCount } = await read('/Items?Recursive=true&Filters=IsNotFolder&Limit=1&EnableTotalRecordCount=true' +
      '&ParentId=' + encodeURIComponent(library.ItemId));
    assert.fail(JSON.stringify({ state: task?.State, last: task?.LastExecutionResult?.Status,
      folder: library.RefreshStatus, count: TotalRecordCount, screen: await steps.innerText() }));
  }
  assert.ok(privateValuesAbsent(await page.context().storageState({ indexedDB: true })));
  assert.ok(privateValuesAbsent(await page.evaluate(() => JSON.stringify(sessionStorage))));
  assert.equal(writes.filter(path => path === settings).length, 4);
  assert.equal(writes.filter(path => path === '/Library/VirtualFolders').length, 1);
  await setupScreen(page, 'webdav-container-library');
  await button('Continue to sign in').click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();

  base = await restart();
  const login = await fetch(base + '/Users/AuthenticateByName', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Readback", Device="Browser", DeviceId="remount", Version="1"' },
    body: JSON.stringify({ Username: 'Owner', Pw: password }) });
  assert.equal(login.status, 200);
  const { AccessToken, ServerId, User } = await login.json();
  assert.equal(ServerId, administrator.ServerId);
  assert.equal(User.Id, administrator.User.Id);
  const mounts = (await read(settings, AccessToken)).mounts.filter(row => row.purpose === 'library');
  assert.deepEqual(mounts.map(row => row.identityRoot).sort(), [movieTarget, remote].sort());
  for (const mount of mounts) assert.deepEqual(mount.writes, []);
  const library = (await read('/Library/VirtualFolders', AccessToken)).find(row => row.Name === 'Two roots');
  assert.deepEqual(library?.Locations.sort(), [movieTarget, remote].sort());
  const { Items } = await read('/Items?Recursive=true&IncludeItemTypes=Movie&Fields=Path', AccessToken);
  for (const [file, bytes] of [[join(movieTarget, local), diskBytes], [join(remote, network), networkBytes]]) {
    const item = Items.find(row => row.Path === file);
    assert.ok(item?.Id, file);
    const stream = await fetch(base + '/Videos/' + item.Id + '/stream?Static=true',
      { headers: { Authorization: 'MediaBrowser Token="' + AccessToken + '"' } });
    assert.equal(stream.status, 200);
    assert.deepEqual(Buffer.from(await stream.arrayBuffer()), bytes);
  }
}
