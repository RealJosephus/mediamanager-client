import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright';
import { createPlayerServer } from '../../apps/web/serve.mjs';

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('signs in under a server base path and browses movies only as requested', async t => {
  const player = await listen(t, await createPlayerServer());
  const user = 'a'.repeat(32), token = 'b'.repeat(32);
  const movies = Array.from({ length: 41 }, (_, index) => ({
    Id: (index + 1).toString(16).padStart(32, '0'), Type: 'Movie', Name: 'Film ' + (index + 1), ProductionYear: 2026,
  }));
  const requests = [];
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    const url = new URL(req.url, 'http://localhost');
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined;
    requests.push({ url, method: req.method, auth: req.headers.authorization, body });
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (url.pathname === '/media/Users/AuthenticateByName') {
      if (body.Pw || body.Username !== 'Movie viewer') { json(401, {}); return; }
      json(200, { User: { Id: user, Name: 'Movie viewer' }, AccessToken: token });
      return;
    }
    if (!req.headers.authorization?.includes('Token="' + token + '"')) { json(401, {}); return; }
    if (url.pathname === '/media/Users/' + user + '/Items') {
      const start = Number(url.searchParams.get('StartIndex')), limit = Number(url.searchParams.get('Limit'));
      const titles = url.searchParams.has('SearchTerm') ? [] : movies;
      json(200, { Items: titles.slice(start, start + limit), TotalRecordCount: titles.length, StartIndex: start });
    } else if (url.pathname === '/media/Users/' + user + '/Items/' + movies[40].Id) {
      json(200, { ...movies[40], Overview: 'The final film in the library.', RunTimeTicks: 900000000,
        UserData: { PlaybackPositionTicks: 125000000 } });
    } else if (url.pathname === '/media/Sessions/Logout') res.writeHead(204).end();
    else json(404, {});
  }));

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(player);
  await page.getByRole('button', { name: 'Media library' }).click();
  assert.equal(requests.length, 0);
  await page.getByLabel('Server URL').fill(api + '/media');
  await page.getByLabel('Username').fill('Movie viewer');
  await page.getByLabel('Password').fill('incorrect');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByText('The server did not accept the username or password.').waitFor();
  await page.getByLabel('Password').fill('');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('button', { name: 'Film 40 2026', exact: true }).waitFor();
  assert.equal(requests.length, 3);
  assert.equal(requests[0].method, 'POST');
  assert.match(requests[0].auth, /^MediaBrowser .*DeviceId="[0-9a-f]{32}"/);
  assert.equal(requests[0].auth, requests[1].auth);
  assert.deepEqual(requests[1].body, { Username: 'Movie viewer', Pw: '' });
  const query = requests[2].url.searchParams;
  assert.equal(query.get('Limit'), '40');
  assert.equal(query.get('IncludeItemTypes'), 'Movie');
  assert.equal(query.get('SortBy'), 'PremiereDate,SortName');

  await page.getByRole('button', { name: 'Load more movies' }).click();
  const last = page.getByRole('button', { name: 'Film 41 2026', exact: true });
  await last.click();
  await page.getByText('The final film in the library.').waitFor();
  assert.equal(requests[3].url.searchParams.get('StartIndex'), '40');
  assert.deepEqual(await page.locator('.library-detail dd').allTextContents(), ['1:30', '0:12']);
  await page.getByRole('button', { name: 'Back to movies' }).click();
  assert.equal(await last.evaluate(button => button === document.activeElement), true);
  await page.getByRole('searchbox').fill('no match & more');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByText('No movies found.').waitFor();
  assert.equal(requests[5].url.searchParams.get('SearchTerm'), 'no match & more');
  assert.equal(requests[5].url.searchParams.get('StartIndex'), '0');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('button', { name: 'Sign in' }).waitFor();
  assert.equal(requests.length, 7);
  assert.equal(requests[6].url.pathname, '/media/Sessions/Logout');
  assert.equal(requests[6].method, 'POST');
  assert.ok(requests.every(({ url }) => !url.search.includes(token)));
  assert.equal(await page.getByLabel('Password').inputValue(), '');
  await page.getByRole('button', { name: 'Local playback' }).click();
  await page.getByRole('button', { name: 'Choose files' }).waitFor();
});
